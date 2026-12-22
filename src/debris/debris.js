// Rocks and debris: everything loose that lies on the land.
//
// Three layers, placed around the camera every frame by compute shaders and drawn with indirect instancing:
//
//   large   boulders, slabs, logs, stumps       one 11 m cell at a time, out to several hundred metres
//   medium  stones, driftwood, fallen branches  2.3 m cells, out to ~150 m
//   near    patches of pebbles, gravel, twigs, bark, shells   0.55 m cells, fading out by 25–60 m
//
// Large objects go first, into a small map with one slot per cell ( `solidsP`, `solidsI` ). The other layers read that map to find
// what is nearby, and that is how clusters form: a boulder draws stones and gravel to its foot, a log draws branches and bark.
// The ground shader reads the same map to pile soil and shade against big objects, and the collision system copies back
// the few slots around the character.
//
// Nothing is stored. Every cell's contents are a function of its coordinates and the land's seed, so the same land always has
// the same stones, cells recycle as the camera moves, and there is nothing to stream.
//
// Budget: cost scales with near range² and near density, then with medium. Small things are limited by distance first.
// Measure the real frame rate before raising either; the panel shows how many of each are drawn.

import * as THREE from 'three/webgpu';
import { Fn, If, float, int, uint, vec2, vec3, vec4, uniform, uniformArray, instancedArray, instanceIndex, storage, atomicAdd, atomicStore,
	abs, atan, clamp, cos, exp, floor, length, max, min, mix, pow, select, sin, smoothstep } from 'three/tsl';
import { hash21, simplex } from '../terrain/noise.js';
import { LAYERS, LANDSCAPES, habitats, rests, scores, clump, skirt, jsOps, hash, simplexJS } from './rules.js';
import { createDebrisMaterial } from './material.js';
import { Colliders } from './colliders.js';

export const DEBRIS_QUALITY = {
	low: { large: 380, medium: 70, near: 26, density: 0.7 },
	medium: { large: 520, medium: 110, near: 38, density: 0.9 },
	high: { large: 680, medium: 150, near: 56, density: 1 },
};
const S = 128; // slots per side of the solids map
const CAP = { large: [ 400, 3000 ], medium: [ 3000, 9000 ], near: [ 5000, 12000 ] };
const EXCLUDE = 8, WINDOW = 7;

const tslOps = {
	add: ( a, b ) => float( a ).add( b ), sub: ( a, b ) => float( a ).sub( b ), mul: ( a, b ) => float( a ).mul( b ), div: ( a, b ) => float( a ).div( b ),
	max: ( a, b ) => max( a, b ), exp: ( a ) => exp( a ), ss: ( a, b, x ) => smoothstep( a, b, x ),
};

export async function loadDebrisAssets() {

	const base = new URL( '../../assets/debris/', import.meta.url ).href, loader = new THREE.TextureLoader();
	const tex = async ( n, srgb ) => { const t = await loader.loadAsync( base + n ); t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace; t.flipY = false; t.anisotropy = 4; return t; };
	const [ data, color, normal ] = await Promise.all( [ fetch( base + 'debris.json' ).then( ( r ) => r.json() ), tex( 'atlas_color.webp', true ), tex( 'atlas_normal.webp', false ) ] );
	return { data, atlas: { color, normal } };

}
// atlas tile of each kind, for its average colour
const TILES = { boulderA: 0, boulderB: 1, boulderC: 2, slab: 3, cobble: 4, angular: 5, shard: 6, pebbles: 8, gravel: 5, log: 9, snag: 10, stump: 11, twigs: 12, branch: 12, litter: 13, shells: 14, driftwood: 15 };

export class Debris {

	/** @param ground see ground.js  @param assets from loadDebrisAssets() */
	constructor( renderer, ground, assets, { quality = 'high', cpu = false } = {} ) {

		const Q = DEBRIS_QUALITY[ quality ];
		Object.assign( this, { renderer, ground, cpu, Q } );
		this.group = new THREE.Group();
		this.group.name = 'Rocks and debris';
		const U = this.uniforms = { cam: uniform( new THREE.Vector3() ), viewProj: uniform( new THREE.Matrix4() ), who: uniform( new THREE.Vector2() ), slopeLimit: uniform( 1.12 ), cluster: uniform( 1 ), burial: uniform( 1 ),
			moss: uniform( 0 ), lichen: uniform( 0 ), dust: uniform( 0 ), bleach: uniform( 0 ), contact: uniform( 1 ) };
		this.exclusions = Array.from( { length: EXCLUDE }, () => new THREE.Vector4( 0, 0, - 1, 0 ) ); // x, z, radius
		U.exclude = uniformArray( this.exclusions, 'vec4' );
		this.layers = {};
		for ( const name in LAYERS ) {

			const L = LAYERS[ name ], mixes = L.kinds.map( () => 1 );
			this.layers[ name ] = { ...L, name, on: uniform( 1 ), density: uniform( Q.density ), size: uniform( 1 ), range: uniform( Q[ name ] ), maxRange: Q[ name ], mixes, mix: uniformArray( mixes, 'float' ), salt: { large: 100, medium: 200, near: 300 }[ name ] };

		}
		this.solidsP = instancedArray( S * S, 'vec4' ); // x, y, z, size ( 0 = empty )
		this.solidsI = instancedArray( S * S, 'vec4' ); // kind, turn, size, pitch

		this._draws( assets );
		this.colliders = new Colliders( ground.heightAt, LAYERS.large.kinds, assets.data.meshes );
		this.trunks = null; // set by the vegetation: { kernel, buffer }
		this.style = null;
		this.setLandscape( 'Coastal' );
		if ( ! cpu ) this._kernels();
		this._last = { x: 1e9, z: 1e9 }; this._busy = false; this._who = { x: 1e9, z: 1e9 };

	}

	// ------------------------------------------------------------ meshes and draw arguments

	_draws( { data, atlas } ) {

		const geometry = ( d ) => {

			const g = new THREE.BufferGeometry();
			g.setAttribute( 'position', new THREE.Float32BufferAttribute( d.p.map( ( v ) => v / 4000 ), 3 ) );
			g.setAttribute( 'normal', new THREE.Float32BufferAttribute( d.n.map( ( v ) => v / 127 ), 3 ) );
			g.setAttribute( 'uv', new THREE.Float32BufferAttribute( d.u.map( ( v ) => v / 8192 ), 2 ) );
			g.setIndex( d.i );
			g.boundingSphere = new THREE.Sphere( new THREE.Vector3(), Infinity );
			return g;

		};
		const list = this.draws = [];
		let total = 0;
		for ( const name in this.layers ) this.layers[ name ].kinds.forEach( ( kind ) => {

			for ( let l = 0; l < ( kind.oneLod ? 1 : 2 ); l ++ ) { const cap = CAP[ name ][ l ]; list.push( { index: list.length, layer: name, kind, lod: l, base: total, cap, geometry: geometry( data.meshes[ kind.name + l ] ) } ); total += cap; }

		} );
		const argData = new Uint32Array( list.length * 5 );
		list.forEach( ( d ) => { argData[ d.index * 5 ] = d.geometry.index.count; } );
		this.argAttr = new THREE.IndirectStorageBufferAttribute( argData, 1 );
		this.listA = instancedArray( total, 'vec4' ); // x, y, z, floor( size·256 ) + turn
		this.listB = instancedArray( total, 'vec4' ); // ground slope x, z, random, pitch
		for ( const d of list ) {

			d.geometry.setIndirect( this.argAttr, d.index * 20 );
			const at = instanceIndex.add( uint( d.base ) );
			d.material = createDebrisMaterial( { ground: this.ground, atlas, kind: d.kind, layer: d.layer, mean: data.means[ TILES[ d.kind.name ] ], A: this.listA.element( at ).toVar(), B: this.listB.element( at ).toVar(), look: this.uniforms } );
			d.mesh = new THREE.Mesh( d.geometry, d.material );
			d.mesh.name = d.kind.name + d.lod;
			d.mesh.frustumCulled = false;
			d.mesh.receiveShadow = true;
			d.mesh.castShadow = d.layer === 'large' || ( d.layer === 'medium' && d.lod === 0 ); // ground cover has contact shading instead
			this.group.add( d.mesh );

		}
		this.find = ( name, lod ) => list.find( ( d ) => d.kind.name === name && d.lod === lod ) || list.find( ( d ) => d.kind.name === name );

	}

	// ------------------------------------------------------------ TSL helpers shared by the kernels and the ground shader

	slot( cell ) { return int( cell.y ).bitAnd( S - 1 ).mul( S ).add( int( cell.x ).bitAnd( S - 1 ) ); }

	// distance from a point to the surface of the object in a slot ( logs are capsules, the rest discs )
	_gap( xz, P, I ) {

		const d = xz.sub( P.xz ).toVar(), a = I.y.mul( Math.PI * 2 ), axis = vec2( cos( a ), sin( a ).negate() ).toVar();
		const isLog = I.x.greaterThan( 3.5 ).and( I.x.lessThan( 5.5 ) );
		const along = clamp( d.dot( axis ), P.w.mul( - 0.92 ), P.w.mul( 0.92 ) );
		return select( isLog, length( d.sub( axis.mul( along ) ) ).sub( P.w.mul( 0.09 ) ), length( d ).sub( P.w.mul( 0.78 ) ) );

	}

	/** For the ground shader and grass: metres to the nearest big object ( negative = underneath it ), and its size. */
	contact( xz ) {

		const c = xz.div( LAYERS.large.cell ).toVar(), c0 = floor( c.sub( 0.5 ) ).toVar(), best = vec2( 50, 1 ).toVar();
		for ( const [ ox, oy ] of [ [ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ] ] ) {

			const s = this.slot( c0.add( vec2( ox, oy ) ) ).toVar(), P = this.solidsP.element( s ).toVar();
			If( P.w.greaterThan( 0 ), () => { const g = this._gap( xz, P, this.solidsI.element( s ) ).toVar(); If( g.lessThan( best.x ), () => { best.assign( vec2( g, P.w ) ); } ); } );

		}
		return best;

	}

	// ------------------------------------------------------------ GPU placement

	_kernels() {

		const { ground, uniforms: U, layers } = this, args = storage( this.argAttr, 'uint', this.argAttr.count ).toAtomic();
		const seed = ( L, k ) => ground.seed.mul( 17 ).add( L.salt + k );
		const excluded = ( xz ) => { const m = float( 1 ).toVar(); for ( let i = 0; i < EXCLUDE; i ++ ) { const e = U.exclude.element( i ); m.mulAssign( select( e.z.greaterThan( 0 ).and( length( xz.sub( e.xy ) ).lessThan( e.z ) ), 0, 1 ) ); } return m; };
		const visible = ( p, r ) => { const q = U.viewProj.mul( vec4( p, 1 ) ).toVar(), w = q.w.add( r ); return w.greaterThan( 0 ).and( abs( q.x ).lessThan( w.mul( 1.03 ).add( r * 2 ) ) ).and( abs( q.y ).lessThan( w.mul( 1.3 ).add( r * 2 ) ) ); };
		const append = ( d, a, b ) => {

			const n = atomicAdd( args.element( uint( d.index * 5 + 1 ) ), uint( 1 ) ).toVar();
			If( n.lessThan( uint( d.cap ) ), () => { this.listA.element( n.add( uint( d.base ) ) ).assign( a ); this.listB.element( n.add( uint( d.base ) ) ).assign( b ); } )
				.Else( () => { atomicStore( args.element( uint( d.index * 5 + 1 ) ), uint( d.cap ) ); } );

		};
		// draws a kind in proportion to its score; returns its index and size range
		const choose = ( L, sc, sum, r ) => {

			const k = float( - 1 ).toVar(), lim = vec3( 0 ).toVar(), left = sum.mul( r ).toVar();
			sc.forEach( ( v, i ) => { If( k.lessThan( 0 ).and( left.lessThanEqual( v ).or( i === sc.length - 1 ? float( 1 ).greaterThan( 0 ) : float( 0 ).greaterThan( 1 ) ) ), () => { k.assign( i ); lim.assign( vec3( ...L.kinds[ i ].size, L.kinds[ i ].pow ) ); } ).Else( () => { left.subAssign( v ); } ); } );
			return { k, lim };

		};
		const cells = ( L, side, body ) => Fn( () => {

			const i = int( instanceIndex ), c = vec2( float( i.mod( side ) ), float( i.div( side ) ) ).sub( side / 2 ).add( floor( U.cam.xz.div( L.cell ) ) ).toVar();
			const rnd = ( k ) => hash21( c, seed( L, k ) );
			const xz = c.add( vec2( rnd( 1 ), rnd( 2 ) ).mul( 0.9 ).add( 0.05 ) ).mul( L.cell ).toVar();
			body( c, rnd, xz, length( xz.sub( U.cam.xz ) ).toVar() );

		} )().compute( side * side );
		const pack = ( size, turn ) => floor( size.mul( 256 ) ).add( turn.mul( 0.98 ) );

		this.kReset = Fn( () => { atomicStore( args.element( instanceIndex.mul( 5 ).add( 1 ) ), uint( 0 ) ); } )().compute( this.draws.length );

		// --- large: fills one slot per cell, and draws it
		const G = layers.large;
		this.kLarge = cells( G, S, ( c, rnd, xz, dist ) => {

			const id = this.slot( c ).toVar(), outP = vec4( 0 ).toVar(), outI = vec4( 0 ).toVar();
			If( dist.lessThan( G.range ).and( G.on.greaterThan( 0 ) ), () => {

				const s = ground.site( xz );
				s.mask = s.mask.mul( excluded( xz ) );
				if ( s.trail ) s.mask = s.mask.mul( smoothstep( s.trail.y.add( 1 ), s.trail.y.add( 3.2 ), s.trail.x ) ); // boulders keep well off paths
				const sc = scores( tslOps, G, habitats( tslOps, s, 0, 0 ), ( i ) => G.mix.element( i ) ).map( ( x ) => x.toVar() ), sum = sc.reduce( ( a, b ) => a.add( b ) ).toVar();
				const gather = mix( float( 1 ), clump( tslOps, simplex( xz.div( 70 ), seed( G, 9 ) ).x ), U.cluster.mul( 0.7 ).min( 1 ) );
				const chance = float( 1 ).sub( exp( sum.mul( gather ).mul( G.density ).negate() ) ).mul( rests( tslOps, s, U.slopeLimit ) );
				If( rnd( 3 ).lessThan( chance ), () => {

					const { k, lim } = choose( G, sc, sum, rnd( 4 ) ), size = mix( lim.x, lim.y, pow( rnd( 5 ), lim.z ) ).mul( G.size ).toVar(), turn = rnd( 6 ).toVar(), pitch = float( 0 ).toVar();
					const y = ground.height( xz ).toVar();
					If( k.greaterThan( 3.5 ).and( k.lessThan( 5.5 ) ), () => { // logs span the ground between their ends

						// and mostly lie across the slope, where they would stop rolling
						const across = atan( s.gx, s.gz ).div( Math.PI * 2 );
						turn.assign( mix( turn, across.add( rnd( 7 ).sub( 0.5 ).mul( 0.22 ) ).add( 1 ).fract(), smoothstep( 0.12, 0.3, s.slope ) ) );
						const a = turn.mul( Math.PI * 2 ), axis = vec2( cos( a ), sin( a ).negate() ).mul( size.mul( 0.75 ) ).toVar();
						const h1 = ground.height( xz.add( axis ) ).toVar(), h2 = ground.height( xz.sub( axis ) ).toVar();
						pitch.assign( atan( h1.sub( h2 ).div( size.mul( 1.5 ) ) ) );
						y.assign( max( h1.add( h2 ).mul( 0.5 ), y.sub( 0.05 ) ) );

					} ).Else( () => { y.subAssign( s.slope.mul( size ).mul( 0.32 ).add( rnd( 8 ).mul( size ).mul( 0.2 ).mul( U.burial ) ) ); } );
					outP.assign( vec4( xz.x, y, xz.y, size ) );
					outI.assign( vec4( k, turn, size, pitch ) );
					const p = vec3( xz.x, y, xz.y );
					If( dist.lessThan( size.mul( 330 ).add( 60 ) ).and( dist.lessThan( 50 ).or( visible( p, 5 ) ) ), () => {

						const a = vec4( p, pack( size, turn ) ).toVar(), b = vec4( s.gx, s.gz, rnd( 10 ), pitch ).toVar(), close = dist.lessThan( size.mul( 30 ).add( 16 ) );
						G.kinds.forEach( ( kind, i ) => { If( k.equal( i ), () => { If( close, () => { append( this.find( kind.name, 0 ), a, b ); } ).Else( () => { append( this.find( kind.name, 1 ), a, b ); } ); } ); } );

					} );

				} );

			} );
			this.solidsP.element( id ).assign( outP );
			this.solidsI.element( id ).assign( outI );

		} );

		// --- what the smaller layers feel of the big objects around them
		const around = ( xz ) => {

			const c = floor( xz.div( G.cell ) ).toVar(), rock = float( 0 ).toVar(), log = float( 0 ).toVar(), under = float( 0 ).toVar();
			for ( let j = - 1; j <= 1; j ++ ) for ( let i = - 1; i <= 1; i ++ ) {

				const id = this.slot( c.add( vec2( i, j ) ) ).toVar(), P = this.solidsP.element( id ).toVar();
				If( P.w.greaterThan( 0 ), () => {

					const I = this.solidsI.element( id ).toVar(), d = this._gap( xz, P, I ).toVar();
					If( d.lessThan( - 0.02 ), () => { under.assign( 1 ); } );
					If( I.x.lessThan( 3.5 ), () => { rock.assign( max( rock, skirt( tslOps, d, P.w ) ) ); } ).Else( () => { log.assign( max( log, skirt( tslOps, d, 1.3 ) ) ); } );

				} );

			}
			return { rock: rock.mul( U.cluster ), log: log.mul( U.cluster ), under };

		};
		const small = ( L, near ) => cells( L, Math.ceil( L.maxRange * 2 / L.cell / 8 ) * 8, ( c, rnd, xz, dist ) => {

			If( dist.lessThan( L.range ).and( L.on.greaterThan( 0 ) ), () => {

				const y = ground.height( xz ).toVar(), p = vec3( xz.x, y, xz.y ).toVar();
				If( dist.lessThan( near ? 3 : 20 ).or( visible( p, near ? 0.6 : 1.5 ) ), () => {

					const s = ground.site( xz );
					s.y = y; // the tide line is centimetres thin
					s.mask = s.mask.mul( excluded( xz ) );
					if ( s.trail ) s.mask = s.mask.mul( smoothstep( s.trail.y.mul( near ? 0.5 : 0.9 ), s.trail.y.add( near ? 0.5 : 0.9 ), s.trail.x ).mul( near ? 0.85 : 1 ).add( near ? 0.15 : 0 ) ); // small stones gather along the edge
					const n = around( xz );
					const sc = scores( tslOps, L, habitats( tslOps, s, n.rock, n.log ), ( i ) => L.mix.element( i ) ).map( ( x ) => x.toVar() ), sum = sc.reduce( ( a, b ) => a.add( b ) ).toVar();
					const gather = mix( float( 1 ), clump( tslOps, simplex( xz.div( near ? 9 : 26 ), seed( L, 9 ) ).x ), U.cluster.min( 1 ) ), steepest = U.slopeLimit.mul( 0.76 ); // small stones roll off sooner than big ones are moved
					// thin out, then shrink away, so nothing pops at the edge of the range
					const edge = dist.div( L.range ), thin = near ? smoothstep( 0.9, 0.35, edge ).mul( 0.6 ).add( 0.4 ) : float( 1 );
					const chance = float( 1 ).sub( exp( sum.mul( gather ).mul( L.density ).negate() ) ).mul( rests( tslOps, s, steepest ) ).mul( n.under.oneMinus() ).mul( thin );
					If( rnd( 3 ).lessThan( chance ), () => {

						const { k, lim } = choose( L, sc, sum, rnd( 4 ) );
						const full = mix( lim.x, lim.y, pow( rnd( 5 ), lim.z ) ).mul( L.size ).mul( near ? 1 : n.rock.mul( 0.7 ).add( 0.85 ) ).toVar(), size = full.mul( smoothstep( 1, 0.8, edge ) ).toVar();
						If( size.greaterThan( 0.02 ).and( near ? dist.lessThan( 1e4 ) : dist.lessThan( full.mul( 300 ).add( 30 ) ) ), () => {

							p.y.subAssign( size.mul( rnd( 8 ) ).mul( near ? 0.02 : 0.22 ).mul( U.burial ) );
							const a = vec4( p, pack( size, rnd( 6 ) ) ).toVar(), b = vec4( clamp( s.gx, - 1.2, 1.2 ), clamp( s.gz, - 1.2, 1.2 ), rnd( 10 ), 0 ).toVar();
							const close = near ? edge.lessThan( 0.36 ) : dist.lessThan( size.mul( 42 ).add( 10 ) );
							L.kinds.forEach( ( kind, i ) => { If( k.equal( i ), () => {

								if ( kind.oneLod ) append( this.find( kind.name, 0 ), a, b );
								else If( close, () => { append( this.find( kind.name, 0 ), a, b ); } ).Else( () => { append( this.find( kind.name, 1 ), a, b ); } );

							} ); } );

						} );

					} );

				} );

			} );

		} );
		this.kMedium = small( layers.medium, false );
		this.kNear = small( layers.near, true );

		// --- the slots around the character, for collisions
		this.windowBuffer = instancedArray( WINDOW * WINDOW * 2, 'vec4' );
		this.kWindow = Fn( () => {

			const i = int( instanceIndex ), c = floor( U.who.div( G.cell ) ).add( vec2( float( i.mod( WINDOW ) ), float( i.div( WINDOW ) ) ).sub( ( WINDOW - 1 ) / 2 ) ), id = this.slot( c ).toVar();
			this.windowBuffer.element( i.mul( 2 ) ).assign( this.solidsP.element( id ) );
			this.windowBuffer.element( i.mul( 2 ).add( 1 ) ).assign( this.solidsI.element( id ) );

		} )().compute( WINDOW * WINDOW );

	}

	// ------------------------------------------------------------ CPU placement: the same rules, in plain JavaScript

	placeCPU( cx, cz ) {

		const { ground, layers, uniforms: U } = this, o = jsOps, seed = ground.seed.value * 17, A = this.listA.value.array, B = this.listB.value.array, SP = this.solidsP.value.array, SI = this.solidsI.value.array;
		const counts = this.draws.map( () => 0 ), ss = o.ss, cluster = U.cluster.value;
		const push = ( name, lod, a, b ) => { const d = this.find( name, lod ), n = counts[ d.index ]; if ( n >= d.cap ) return; counts[ d.index ] ++; A.set( a, ( d.base + n ) * 4 ); B.set( b, ( d.base + n ) * 4 ); };
		const blocked = ( x, z ) => ( this.ground.trailAt ? this.ground.trailAt( x, z ) < 2 : false ) || this.exclusions.some( ( e ) => e.z > 0 && Math.hypot( x - e.x, z - e.y ) < e.z );
		const pick = ( L, sc, sum, r ) => { let left = sum * r; for ( let i = 0; i < sc.length; i ++ ) { if ( left <= sc[ i ] || i === sc.length - 1 ) return i; left -= sc[ i ]; } };
		const gap = ( x, z, i ) => {

			const px = SP[ i ], pz = SP[ i + 2 ], w = SP[ i + 3 ], k = SI[ i ], dx = x - px, dz = z - pz;
			if ( k < 3.5 || k > 5.5 ) return Math.hypot( dx, dz ) - w * 0.78;
			const a = SI[ i + 1 ] * Math.PI * 2, ax = Math.cos( a ), az = - Math.sin( a ), t = Math.min( w * 0.92, Math.max( - w * 0.92, dx * ax + dz * az ) );
			return Math.hypot( dx - ax * t, dz - az * t ) - w * 0.09;

		};
		SP.fill( 0 );
		const run = ( L, range, body ) => {

			const n = Math.ceil( range / L.cell ), c0 = Math.floor( cx / L.cell ), c1 = Math.floor( cz / L.cell );
			for ( let j = - n; j <= n; j ++ ) for ( let i = - n; i <= n; i ++ ) {

				const X = c0 + i, Z = c1 + j, rnd = ( k ) => hash( X, Z, seed + L.salt + k ), x = ( X + rnd( 1 ) * 0.9 + 0.05 ) * L.cell, z = ( Z + rnd( 2 ) * 0.9 + 0.05 ) * L.cell, dist = Math.hypot( x - cx, z - cz );
				if ( dist > range || ! L.on.value ) continue;
				const s = ground.siteAt( x, z );
				if ( s && ! blocked( x, z ) ) body( X, Z, rnd, x, z, dist, s );

			}

		};
		const G = layers.large;
		run( G, Math.min( 280, G.range.value ), ( X, Z, rnd, x, z, dist, s ) => {

			const sc = scores( o, G, habitats( o, s, 0, 0 ), ( i ) => G.mixes[ i ] ), sum = sc.reduce( ( a, b ) => a + b ), g = 1 + ( clump( o, simplexJS( x / 70, z / 70, seed + G.salt + 9 ) ) - 1 ) * Math.min( 1, cluster * 0.7 );
			if ( rnd( 3 ) >= ( 1 - Math.exp( - sum * g * G.density.value ) ) * rests( o, s, U.slopeLimit.value ) ) return;
			const k = pick( G, sc, sum, rnd( 4 ) ), K = G.kinds[ k ], size = ( K.size[ 0 ] + ( K.size[ 1 ] - K.size[ 0 ] ) * rnd( 5 ) ** K.pow ) * G.size.value;
			let turn = rnd( 6 ), pitch = 0, y = ground.heightAt( x, z );
			if ( K.type === 'log' ) {

				const across = Math.atan2( s.gx, s.gz ) / ( Math.PI * 2 ), t = across + ( rnd( 7 ) - 0.5 ) * 0.22 + 1;
				turn += ( t - Math.floor( t ) - turn ) * ss( 0.12, 0.3, s.slope );
				const a = turn * Math.PI * 2, ax = Math.cos( a ) * size * 0.75, az = - Math.sin( a ) * size * 0.75, h1 = ground.heightAt( x + ax, z + az ), h2 = ground.heightAt( x - ax, z - az );
				pitch = Math.atan( ( h1 - h2 ) / ( size * 1.5 ) ); y = Math.max( ( h1 + h2 ) / 2, y - 0.05 );

			} else y -= s.slope * size * 0.32 + rnd( 8 ) * size * 0.2 * U.burial.value;
			const id = ( ( Z & ( S - 1 ) ) * S + ( X & ( S - 1 ) ) ) * 4;
			SP.set( [ x, y, z, size ], id ); SI.set( [ k, turn, size, pitch ], id );
			push( K.name, dist < size * 30 + 16 ? 0 : 1, [ x, y, z, Math.floor( size * 256 ) + turn * 0.98 ], [ s.gx, s.gz, rnd( 10 ), pitch ] );

		} );
		for ( const L of [ layers.medium, layers.near ] ) {

			const near = L === layers.near, range = Math.min( near ? 24 : 70, L.range.value );
			run( L, range, ( X, Z, rnd, x, z, dist, s ) => {

				s.y = ground.heightAt( x, z );
				let rock = 0, log = 0;
				const c = Math.floor( x / G.cell ), d = Math.floor( z / G.cell );
				for ( let j = - 1; j <= 1; j ++ ) for ( let i = - 1; i <= 1; i ++ ) {

					const id = ( ( ( d + j ) & ( S - 1 ) ) * S + ( ( c + i ) & ( S - 1 ) ) ) * 4;
					if ( ! SP[ id + 3 ] ) continue;
					const e = gap( x, z, id );
					if ( e < - 0.02 ) return;
					if ( SI[ id ] < 3.5 ) rock = Math.max( rock, skirt( o, e, SP[ id + 3 ] ) ); else log = Math.max( log, skirt( o, e, 1.3 ) );

				}
				rock *= cluster; log *= cluster;
				const sc = scores( o, L, habitats( o, s, rock, log ), ( i ) => L.mixes[ i ] ), sum = sc.reduce( ( a, b ) => a + b ), f = near ? 9 : 26, g = 1 + ( clump( o, simplexJS( x / f, z / f, seed + L.salt + 9 ) ) - 1 ) * Math.min( 1, cluster ), edge = dist / range;
				if ( rnd( 3 ) >= ( 1 - Math.exp( - sum * g * L.density.value ) ) * rests( o, s, U.slopeLimit.value * 0.76 ) * ( near ? ss( 0.9, 0.35, edge ) * 0.6 + 0.4 : 1 ) ) return;
				const K = L.kinds[ pick( L, sc, sum, rnd( 4 ) ) ], size = ( K.size[ 0 ] + ( K.size[ 1 ] - K.size[ 0 ] ) * rnd( 5 ) ** K.pow ) * L.size.value * ( near ? 1 : 0.85 + rock * 0.7 ) * ss( 1, 0.8, edge );
				if ( size > 0.02 ) push( K.name, edge < 0.36 ? 0 : 1, [ x, s.y - size * rnd( 8 ) * ( near ? 0.02 : 0.22 ) * U.burial.value, z, Math.floor( size * 256 ) + rnd( 6 ) * 0.98 ], [ s.gx, s.gz, rnd( 10 ), 0 ] );

			} );

		}
		counts.forEach( ( n, i ) => { this.argAttr.array[ i * 5 + 1 ] = n; } );
		for ( const b of [ this.listA.value, this.listB.value, this.solidsP.value, this.solidsI.value, this.argAttr ] ) b.needsUpdate = true;
		this.counts = counts;

	}

	// ------------------------------------------------------------ use

	/** 'Alpine', 'Desert', 'Coastal', 'Forest', 'River', or your own { mix, moss, lichen, dust, bleach }. */
	setLandscape( style ) {

		const s = typeof style === 'string' ? LANDSCAPES[ style ] : style;
		this.style = style;
		for ( const name in this.layers ) this.layers[ name ].kinds.forEach( ( k, i ) => { this.layers[ name ].mixes[ i ] = s.mix[ k.name ] ?? 1; } );
		for ( const k of [ 'moss', 'lichen', 'dust', 'bleach' ] ) this.uniforms[ k ].value = s[ k ];
		this.refresh();

	}

	/** Keep areas clear: [ { x, z, r } ], up to eight. Roads and paths of any shape go in the ground's mask texture instead. */
	setExclusions( list ) { this.exclusions.forEach( ( e, i ) => { const a = list[ i ]; e.set( a ? a.x : 0, a ? a.z : 0, a ? a.r : - 1, 0 ); } ); this.refresh(); }

	refresh() { this._last = { x: 1e9, z: 1e9 }; this._who = { x: 1e9, z: 1e9 }; }

	/** Every frame. `who`: position of the character collisions are for, or null. */
	update( camera, who = null ) {

		if ( ! this.ground.ready() ) return;
		const r = this.renderer, c = camera.position, U = this.uniforms;
		U.cam.value.copy( c );
		if ( this.cpu ) {

			if ( ! this._busy && Math.hypot( c.x - this._last.x, c.z - this._last.z ) > 3 ) {

				this._busy = true;
				const far = ! this._grid || Math.hypot( c.x - this._grid.x, c.z - this._grid.z ) > 30, at = { x: c.x, z: c.z };
				( far ? this.ground.prepare( c ) : Promise.resolve() ).then( () => { if ( far ) this._grid = at; this.placeCPU( at.x, at.z ); this._last = at; this._busy = false; this._collect( who ); } );

			}

		} else {

			U.viewProj.value.multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
			r.compute( this.kReset );
			r.compute( this.kLarge );
			if ( this.layers.medium.on.value ) r.compute( this.kMedium );
			if ( this.layers.near.on.value && c.y - this.ground.heightAt( c.x, c.z ) < 60 ) r.compute( this.kNear );

		}
		if ( who && ! this._reading && Math.hypot( who.x - this._who.x, who.z - this._who.z ) > 3 ) this._collect( who );

	}

	async _collect( who ) {

		if ( ! who || this._reading ) return;
		this._reading = true;
		this._who = { x: who.x, z: who.z };
		this.uniforms.who.value.set( who.x, who.z );
		try {

			let solids, trunks = null;
			if ( this.trunks ) this.renderer.compute( this.trunks.kernel );
			const t = this.trunks ? this.renderer.getArrayBufferAsync( this.trunks.buffer.value ) : null;
			if ( this.cpu ) {

				const P = this.solidsP.value.array, I = this.solidsI.value.array, G = LAYERS.large.cell, a = [];
				for ( let j = - 3; j <= 3; j ++ ) for ( let i = - 3; i <= 3; i ++ ) { const id = ( ( ( Math.floor( who.z / G ) + j ) & ( S - 1 ) ) * S + ( ( Math.floor( who.x / G ) + i ) & ( S - 1 ) ) ) * 4; a.push( ...P.subarray( id, id + 4 ), ...I.subarray( id, id + 4 ) ); }
				solids = a;

			} else {

				this.renderer.compute( this.kWindow );
				solids = new Float32Array( await this.renderer.getArrayBufferAsync( this.windowBuffer.value ) );

			}
			if ( t ) trunks = new Float32Array( await t );
			this.colliders.set( solids, trunks );

		} catch { this._who = { x: 1e9, z: 1e9 }; }
		this._reading = false;

	}

	/** How many of each kind were drawn, for tuning. */
	async count() {

		const a = this.cpu ? this.argAttr.array : new Uint32Array( await this.renderer.getArrayBufferAsync( this.argAttr ) ), out = {};
		for ( const d of this.draws ) { out[ d.layer ] = ( out[ d.layer ] || 0 ) + a[ d.index * 5 + 1 ]; out.triangles = ( out.triangles || 0 ) + a[ d.index * 5 + 1 ] * d.geometry.index.count / 3; }
		return out;

	}

}
