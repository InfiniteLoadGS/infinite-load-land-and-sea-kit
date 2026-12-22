// Trees and grass, placed and culled entirely on the GPU.
//
// The world is divided into cells. Every frame a compute pass looks at each cell around the camera, rolls dice that depend only
// on the cell (so a tree is always in the same place), asks the terrain clipmap for height, slope and climate there, and
// appends whatever survives the biome rules and the view frustum to an instance list. Atomic counters fill in the
// draw arguments, and the meshes are drawn indirectly. The CPU never knows how many trees there are.
//
// Trees have three levels of detail, all baked from scanned Poly Haven models with millions of triangles:
//   hero   real wood (trunk and limbs as a mesh with bark) and a few hundred small bent cards, each one a picture of the actual
//          leaves or needles in that spot: 4,000 to 6,000 triangles a tree
//   near   14 cards: eight half-planes around the trunk, each showing the branches of its own 45° sector, and six
//          horizontal slices of the crown. Unlike crossed billboards these have real parallax and look right from above
//   far    one camera-facing quad showing the whole tree
// Ferns and bushes fill the space between grass and trees: bent cards nearby, three crossed pictures further off.
// Beyond the tree range the ground shader takes over with the forest's colour (material.js).

import * as THREE from 'three/webgpu';
import { Fn, If, Discard, float, int, uint, vec2, vec3, vec4, uniform, instancedArray, instanceIndex, attribute, storage, atomicAdd, atomicStore, texture, uv, varying,
	positionGeometry, positionWorld, normalGeometry, cameraPosition, cameraViewMatrix, frontFacing, screenCoordinate, property, time,
	abs, clamp, cos, cross, dFdx, dFdy, dot, sign, floor, fract, length, max, min, mix, normalize, pow, saturate, select, sin, smoothstep, sqrt, step } from 'three/tsl';
import { loadStrip } from './textures.js';
import { hash21, simplex } from './noise.js';
import { forestDensity, beachTop, snowCover } from './material.js';

const RANGE = { low: { trees: 1500, near: 130, hero: 20, grass: 26, under: 45, plant: 9 }, medium: { trees: 2200, near: 190, hero: 32, grass: 40, under: 70, plant: 14 }, high: { trees: 3000, near: 260, hero: 46, grass: 62, under: 110, plant: 22 } };
const CELL = { trees: 6.5, grass: 0.5, fern: 1.25, bush: 3.6 };
const CAP = { hero: 500, plant: 1500, plantFar: 12000, near: 9000, far: 160000, grass: 40000 };

export async function createVegetation( renderer, terrain, { onStatus = () => {}, quality = 'high', debris = null, clouds = null } = {} ) {

	onStatus( 'Planting…' );
	const base = new URL( '../../assets/terrain/', import.meta.url ).href, loader = new THREE.TextureLoader();
	const tex = async ( name, srgb = false, repeat = false ) => {

		const t = await loader.loadAsync( base + name );
		t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
		t.anisotropy = 4;
		t.flipY = false;
		if ( repeat ) t.wrapS = t.wrapT = THREE.RepeatWrapping;
		return t;

	};
	const group = new THREE.Group();
	group.name = 'Vegetation';
	let A;
	try {

		const names = [ 'fir', 'broadleaf' ];
		const [ meta, grassC, grassN, under, underC, underN, barkC, barkN, heroes, ...t ] = await Promise.all( [
			fetch( base + 'trees.json' ).then( ( r ) => r.json() ), 
			tex( 'grass_card_color.webp', true ), tex( 'grass_card_normal.webp' ),
			fetch( base + 'under.json' ).then( ( r ) => r.json() ), tex( 'under_color.webp', true ), tex( 'under_normal.webp' ),
			loadStrip( base + 'bark_color.jpg', 4, true ), loadStrip( base + 'bark_normal.jpg', 4 ),
			Promise.all( names.map( async ( n ) => ( { data: await fetch( `${ base }${ n }_hero.json` ).then( ( r ) => r.json() ), color: await tex( n + '_leaf_color.webp', true ), normal: await tex( n + '_leaf_normal.webp' ) } ) ) ),
			...names.flatMap( ( n ) => [ tex( n + '_color.webp', true ), tex( n + '_normal.webp' ), tex( n + '_far_color.webp', true ), tex( n + '_far_normal.webp' ) ] ) ] );
		A = { meta, grassC, grassN, under, underC, underN, barkC, barkN, heroes, trees: names.map( ( n, i ) => ( { ...meta[ n ], color: t[ i * 4 ], normal: t[ i * 4 + 1 ], farColor: t[ i * 4 + 2 ], farNormal: t[ i * 4 + 3 ] } ) ) };

	} catch ( e ) {

		console.warn( 'Vegetation assets failed to load; the land stays bare.', e );
		return { group, update() {}, regenerate() {} };

	}

	const { clip, uniforms: u } = terrain, R = { ...RANGE[ quality ] };
	const v = {
		cam: uniform( new THREE.Vector3() ), viewProj: uniform( new THREE.Matrix4() ), sun: uniform( new THREE.Vector3( 0, 1, 0 ) ), sunColor: uniform( new THREE.Color() ),
		treeRange: uniform( R.trees ), near: uniform( R.near ), hero: uniform( R.hero ), underRange: uniform( R.under ), plant: uniform( R.plant ), underDensity: uniform( 1 ), grassRange: uniform( R.grass ), wind: uniform( 1 ), windDir: uniform( new THREE.Vector2( 1, 0 ) ),
		density: uniform( 1 ), grassDensity: uniform( 1 ), treeScale: uniform( 1 ),
	};
	u.treeRange.value = R.trees;

	// ------------------------------------------------------------ geometry
	const quads = ( list ) => { // { p: [4 corners], uv: [x, y, w, h], U, V, D }, corners as (0,0) (1,0) (0,1) (1,1), v up

		const P = [], T = [], AU = [], AD = [], I = [];
		for ( const q of list ) {

			const k = P.length / 3;
			for ( let c = 0; c < 4; c ++ ) { P.push( ...q.p[ c ] ); T.push( q.uv[ 0 ] + ( c & 1 ) * q.uv[ 2 ], q.uv[ 1 ] + ( 1 - ( c >> 1 ) ) * q.uv[ 3 ] ); AU.push( ...q.U ); AD.push( ...q.D ); }
			I.push( k, k + 1, k + 2, k + 2, k + 1, k + 3 );

		}
		const g = new THREE.BufferGeometry();
		g.setAttribute( 'position', new THREE.Float32BufferAttribute( P, 3 ) );
		g.setAttribute( 'normal', new THREE.Float32BufferAttribute( AD, 3 ) ); // out of the card
		g.setAttribute( 'cardU', new THREE.Float32BufferAttribute( AU, 3 ) );
		g.setAttribute( 'uv', new THREE.Float32BufferAttribute( T, 2 ) );
		g.setIndex( I );
		return g;

	};
	const nearGeometry = ( m ) => {

		const list = [], H = m.height, r = m.radius;
		m.strips.forEach( ( s, k ) => {

			const a = k * Math.PI / 4, U = [ Math.cos( a ), 0, Math.sin( a ) ], D = [ - Math.sin( a ), 0, Math.cos( a ) ];
			const x0 = - 0.04 / 0.96 * r, n = 3; // the strip starts a little behind the trunk's axis
			for ( let i = 0; i < n; i ++ ) {

				const y0 = H * i / n, y1 = H * ( i + 1 ) / n, pt = ( x, y ) => [ U[ 0 ] * x, y, U[ 2 ] * x ];
				list.push( { p: [ pt( x0, y0 ), pt( r, y0 ), pt( x0, y1 ), pt( r, y1 ) ], uv: [ s[ 0 ], s[ 1 ] + s[ 3 ] * ( 1 - ( i + 1 ) / n ), s[ 2 ], s[ 3 ] / n ], U, D } );

			}

		} );
		for ( const [ x, y, w, h, at, rr ] of m.discs ) { const e = rr * r / 0.98, Y = at * H; list.push( { p: [ [ - e, Y, e ], [ e, Y, e ], [ - e, Y, - e ], [ e, Y, - e ] ], uv: [ x, y, w, h ], U: [ 1, 0, 0 ], D: [ 0, 1, 0 ] } ); }
		return quads( list );

	};
	// baked meshes: positions in mm, everything else as small integers
	const baked = ( m, uvScale ) => {

		const g = new THREE.BufferGeometry(), f = ( a, s, n = 3 ) => new THREE.Float32BufferAttribute( Float32Array.from( a, ( x ) => x / s ), n );
		g.setAttribute( 'position', f( m.p, 1000 ) ); g.setAttribute( 'normal', f( m.D, 127 ) ); g.setAttribute( 'cardU', f( m.U, 127 ) ); g.setAttribute( 'uv', f( m.u, uvScale, 2 ) );
		if ( m.part ) g.setAttribute( 'part', f( m.part, 1, 1 ) );
		g.setIndex( m.i );
		return g;

	};
	const PLANTS = [ 'fernA', 'fernB', 'bush', 'shrub' ];
	const farGeometry = () => quads( [ { p: [ [ - 1, 0, 0 ], [ 1, 0, 0 ], [ - 1, 1, 0 ], [ 1, 1, 0 ] ], uv: [ 0, 0, 1, 1 ], U: [ 1, 0, 0 ], D: [ 0, 0, 1 ] } ] );
	const grassGeometry = () => quads( [ 0, 1, 2 ].map( ( k ) => { const a = k * Math.PI / 3, U = [ Math.cos( a ), 0, Math.sin( a ) ], w = 0.55, h = 0.42; return { p: [ [ - U[ 0 ] * w, 0, - U[ 2 ] * w ], [ U[ 0 ] * w, 0, U[ 2 ] * w ], [ - U[ 0 ] * w, h, - U[ 2 ] * w ], [ U[ 0 ] * w, h, U[ 2 ] * w ] ], uv: [ 0, 0, 1, 1 ], U, D: [ - U[ 2 ], 0, U[ 0 ] ] }; } ) );
	// ------------------------------------------------------------ instance lists and draw arguments
	const draws = [
		{ name: 'fir', geometry: nearGeometry( A.trees[ 0 ] ), cap: CAP.near }, { name: 'firFar', geometry: farGeometry(), cap: CAP.far },
		{ name: 'broadleaf', geometry: nearGeometry( A.trees[ 1 ] ), cap: CAP.near }, { name: 'broadleafFar', geometry: farGeometry(), cap: CAP.far },
		{ name: 'grass', geometry: grassGeometry(), cap: CAP.grass },
		{ name: 'firHero', geometry: baked( A.heroes[ 0 ].data, 4096 ), cap: CAP.hero }, { name: 'broadleafHero', geometry: baked( A.heroes[ 1 ].data, 4096 ), cap: CAP.hero },
		...PLANTS.flatMap( ( n ) => [ { name: n, geometry: baked( A.under[ n ].near, 8192 ), cap: CAP.plant }, { name: n + 'Far', geometry: baked( A.under[ n ].far, 8192 ), cap: CAP.plantFar } ] ),
	];
	let total = 0;
	const argData = new Uint32Array( draws.length * 5 );
	draws.forEach( ( d, i ) => { d.index = i; d.base = total; total += d.cap; argData[ i * 5 ] = d.geometry.index.count; } );
	const argAttr = new THREE.IndirectStorageBufferAttribute( argData, 1 );
	draws.forEach( ( d, i ) => { d.geometry.setIndirect( argAttr, i * 20 ); d.geometry.boundingSphere = new THREE.Sphere( new THREE.Vector3(), Infinity ); } );
	const args = storage( argAttr, 'uint', argData.length ).toAtomic();
	const list = instancedArray( total, 'vec4' ); // x, y, z, packed: floor = scale·100, fraction = turn
	const byName = Object.fromEntries( draws.map( ( d ) => [ d.name, d ] ) );

	const reset = Fn( () => { atomicStore( args.element( instanceIndex.mul( 5 ).add( 1 ) ), uint( 0 ) ); } )().compute( draws.length );
	const append = ( d, value ) => {

		const n = atomicAdd( args.element( uint( d.index * 5 + 1 ) ), uint( 1 ) ).toVar();
		If( n.lessThan( uint( d.cap ) ), () => { list.element( n.add( uint( d.base ) ) ).assign( value ); } )
			.Else( () => { atomicStore( args.element( uint( d.index * 5 + 1 ) ), uint( d.cap ) ); } );

	};

	// one kernel per kind of thing: `place( cell, rnd, xz, dist )` decides
	const scatter = ( cell, range, place ) => {

		const side = Math.ceil( range * 2 / cell / 8 ) * 8;
		return Fn( () => {

			const i = int( instanceIndex ), c = vec2( float( i.mod( side ) ), float( i.div( side ) ) ).sub( side / 2 ).add( floor( v.cam.xz.div( cell ) ) ).toVar();
			const rnd = ( k ) => hash21( c, float( k ) );
			const xz = c.add( vec2( rnd( 1 ), rnd( 2 ) ).mul( 0.9 ).add( 0.05 ) ).mul( cell ).toVar();
			const dist = length( xz.sub( v.cam.xz ) ).toVar();
			If( dist.lessThan( range ), () => { place( rnd, xz, dist ); } );

		} )().compute( side * side );

	};
	const visible = ( p, radius, margin ) => { // sphere against the frustum's sides, in clip space

		const q = v.viewProj.mul( vec4( p, 1 ) ).toVar(), w = q.w.add( radius );
		return w.greaterThan( 0 ).and( abs( q.x ).lessThan( w.mul( margin ).add( radius * 2 ) ) ).and( abs( q.y ).lessThan( w.mul( margin * 1.3 ).add( radius * 2 ) ) );

	};
	const site = ( xz ) => {

		const lv = floor( clip.levelAt( xz ) ).toVar(), a = clip.fetch( clip.attr, xz, lv ).toVar(), k = clip.fetch( clip.mask, xz, lv ).toVar();
		return { lv, y: a.z, dry: smoothstep( - 0.35, - 0.8, a.w ).toVar(), slope: length( a.xy ).toVar(), curv: k.x, moist: k.y, temp: k.z, hard: k.w, north: a.y.div( sqrt( a.y.mul( a.y ).add( a.x.mul( a.x ) ).add( 1 ) ) ) };

	};
	const pack = ( scale, turn ) => floor( scale.mul( 100 ) ).add( turn.mul( 0.98 ) );

	// what grows in a cell: `then` is called where a tree stands
	const tree = ( rnd, xz, then ) => {

		const s = site( xz ), y = s.y.toVar();
		// open woodland at the edges, closed forest inside
		const density = forestDensity( u, y, s.slope, s.moist, s.temp, s.curv, beachTop( u, s.hard ) ).mul( s.dry ).toVar();
		if ( terrain.trails ) density.mulAssign( terrain.trails.clear( xz, 0.9, 2.3 ) ); // no trunk on a path
		const chance = density.mul( 0.82 ).add( smoothstep( 0.02, 0.4, density ).mul( 0.06 ) ).mul( v.density ).mul( mix( float( 1 ), float( 0.16 ), u.desert ) );
		If( rnd( 3 ).lessThan( chance ), () => {

			const high = saturate( y.div( max( u.treeLine, 1 ) ) ).toVar();
			const scale = rnd( 4 ).mul( 0.75 ).add( 0.62 ).mul( mix( float( 1.12 ), float( 0.6 ), high.mul( high ) ) ).mul( mix( float( 1 ), float( 0.2 ), u.desert ) ).mul( v.treeScale ).toVar();
			const broad = rnd( 5 ).lessThan( u.broadleaf.mul( mix( float( 1.15 ), float( 0.35 ), high ) ) );
			then( s, scale, broad );

		} );

	};
	const kTrees = scatter( CELL.trees, R.trees, ( rnd, xz, dist ) => {

		tree( rnd, xz, ( s, scale, broad ) => {

			const p = vec3( xz.x, clip.heightExact( xz, s.lv ).sub( dist.mul( 0.0007 ).add( 0.15 ) ), xz.y ).toVar();
			If( dist.lessThan( 160 ).or( visible( p, 16, 1.03 ) ), () => {

				const near = v.near, value = vec4( p, pack( scale, rnd( 6 ) ) ).toVar();
				const pick = ( C, N, F, k ) => {

					value.w.assign( pack( scale.mul( k ), rnd( 6 ) ) );
					If( dist.lessThan( v.hero.mul( 1.1 ) ), () => { append( C, value ); } );
					If( dist.greaterThan( v.hero.mul( 0.9 ) ).and( dist.lessThan( near.mul( 1.1 ) ) ), () => { append( N, value ); } );
					If( dist.greaterThan( near.mul( 0.9 ) ), () => { append( F, value ); } );

				};
				If( broad, () => { pick( byName.broadleafHero, byName.broadleaf, byName.broadleafFar, 0.56 ); } ).Else( () => { pick( byName.firHero, byName.fir, byName.firFar, 1.25 ); } );

			} );

		} );

	} );

	// Trunks around a character, for collisions: the same rule, 9×9 cells, copied back by the debris system.
	const TW = 9, trunks = { buffer: instancedArray( TW * TW, 'vec4' ), kernel: null };
	if ( debris ) {

		trunks.kernel = Fn( () => {

			const i = int( instanceIndex ), c = vec2( float( i.mod( TW ) ), float( i.div( TW ) ) ).sub( ( TW - 1 ) / 2 ).add( floor( debris.uniforms.who.div( CELL.trees ) ) ).toVar();
			const rnd = ( k ) => hash21( c, float( k ) ), xz = c.add( vec2( rnd( 1 ), rnd( 2 ) ).mul( 0.9 ).add( 0.05 ) ).mul( CELL.trees ).toVar(), out = vec4( 0 ).toVar();
			tree( rnd, xz, ( s, scale, broad ) => { out.assign( vec4( xz.x, clip.heightExact( xz, s.lv ), xz.y, scale.mul( select( broad, 0.3, 0.2 ) ) ) ); } );
			trunks.buffer.element( i ).assign( out );

		} )().compute( TW * TW );
		debris.trunks = trunks;

	}

	// How much sky the leaves hide around the camera, so rain and snow stop under trees: the same rule once more, then a 48 m map
	// of ( cover, height where the leaves begin ). Refreshed when the camera has moved a little.
	const LC = 17, CN = 96, CS = 0.5, canopy = { list: instancedArray( LC * LC, 'vec4' ), map: instancedArray( CN * CN, 'vec2' ), center: uniform( new THREE.Vector2( 1e6, 1e6 ) ) };
	const cellAt = () => floor( canopy.center.div( CELL.trees ) );
	canopy.kList = Fn( () => {

		const i = int( instanceIndex ), c = vec2( float( i.mod( LC ) ), float( i.div( LC ) ) ).sub( ( LC - 1 ) / 2 ).add( cellAt() ).toVar();
		const rnd = ( k ) => hash21( c, float( k ) ), xz = c.add( vec2( rnd( 1 ), rnd( 2 ) ).mul( 0.9 ).add( 0.05 ) ).mul( CELL.trees ).toVar(), out = vec4( 0 ).toVar();
		tree( rnd, xz, ( s, scale, broad ) => { out.assign( vec4( xz.x, s.y, xz.y, select( broad, scale, scale.negate() ) ) ); } ); // sign = kind
		canopy.list.element( i ).assign( out );

	} )().compute( LC * LC );
	canopy.kMap = Fn( () => {

		const i = int( instanceIndex ), xz = vec2( float( i.mod( CN ) ), float( i.div( CN ) ) ).sub( CN / 2 ).mul( CS ).add( canopy.center ).toVar();
		const c = floor( xz.div( CELL.trees ) ).sub( cellAt() ).add( ( LC - 1 ) / 2 ).toVar(), cover = float( 0 ).toVar(), from = float( 1e5 ).toVar();
		for ( let b = - 2; b <= 2; b ++ ) for ( let a = - 2; a <= 2; a ++ ) {

			const t = canopy.list.element( int( clamp( c.y.add( b ), 0, LC - 1 ) ).mul( LC ).add( int( clamp( c.x.add( a ), 0, LC - 1 ) ) ) ).toVar(), k = abs( t.w );
			If( k.greaterThan( 0 ), () => {

				const broad = t.w.greaterThan( 0 ), r = k.mul( select( broad, 5.6, 2.9 ) ), v = smoothstep( r, r.mul( 0.6 ), length( xz.sub( t.xz ) ) ).toVar();
				If( v.greaterThan( 0.02 ), () => { cover.assign( max( cover, v ) ); from.assign( min( from, t.y.add( k.mul( select( broad, 4.4, 6.5 ) ) ) ) ); } );

			} );

		}
		canopy.map.element( i ).assign( vec2( cover, from ) );

	} )().compute( CN * CN );
	canopy.at = ( xz ) => {

		const q = xz.sub( canopy.center ).div( CS ).add( CN / 2 ), i = int( clamp( q.x, 0, CN - 1 ) ), j = int( clamp( q.y, 0, CN - 1 ) );
		return select( max( abs( q.x.sub( CN / 2 ) ), abs( q.y.sub( CN / 2 ) ) ).lessThan( CN / 2 - 1 ), canopy.map.element( j.mul( CN ).add( i ) ), vec2( 0, 1e5 ) );

	};

	const kGrass = scatter( CELL.grass, R.grass, ( rnd, xz, dist ) => {

		const s = site( xz ), y = s.y.toVar(), top = beachTop( u, s.hard );
		const lush = s.moist.add( u.moisture ).add( s.curv.sub( 0.5 ).mul( 0.35 ) ).sub( max( y.div( max( u.treeLine, 1 ) ).sub( 1 ), 0 ).mul( 0.9 ) );
		const grow = u.grass.mul( smoothstep( 0.42, 0.62, lush ) ).mul( smoothstep( u.rockSlope, u.rockSlope.mul( 0.62 ), s.slope ) ).mul( smoothstep( top.mul( 1.1 ), top.mul( 1.1 ).add( 1.4 ), y ) )
			.mul( snowCover( u, y, s.slope, s.temp, s.curv, float( 0 ) ).oneMinus() ).toVar();
		grow.mulAssign( s.dry );
		if ( terrain.trails ) grow.mulAssign( terrain.trails.grass( xz, rnd( 27 ).sub( 0.5 ).mul( 0.5 ) ) );
		grow.mulAssign( forestDensity( u, y, s.slope, s.moist, s.temp, s.curv, top ).mul( 0.86 ).oneMinus() ); // little grows in deep shade: that is where leaf litter shows
		if ( debris ) { const d = debris.ground.site( xz ); grow.mulAssign( max( smoothstep( 0.6, 0.95, d.above ).mul( 0.85 ), smoothstep( 0.3, 0.42, d.flow ).mul( 0.9 ) ).oneMinus() ); } // nor on rubble or in stream beds
		if ( terrain.contact ) grow.mulAssign( smoothstep( - 0.12, 0.05, terrain.contact( xz ).x ) ); // not under boulders, but right up to them
		const thin = smoothstep( v.grassRange, v.grassRange.mul( 0.55 ), dist );
		If( rnd( 23 ).lessThan( grow.mul( thin.mul( 0.75 ).add( 0.25 ) ).mul( v.grassDensity ) ), () => {

			const p = vec3( xz.x, clip.heightExact( xz, s.lv ).sub( 0.03 ), xz.y ).toVar();
			If( visible( p, 0.8, 1.05 ), () => { append( byName.grass, vec4( p, pack( rnd( 24 ).mul( 0.9 ).add( 0.85 ).mul( thin.mul( 0.85 ).add( 0.15 ) ).mul( s.moist.mul( 0.6 ).add( 0.75 ) ), rnd( 25 ) ) ) ); } );

		} );

	} );

	// Ferns like the moist shade under closed forest; leafy bushes the edge of the wood and damp hollows; dry shrubs open, thin
	// soil. All grow in patches, and leave rubble, boulders, beaches, snow and water alone.
	const under = ( cell, share ) => scatter( cell, R.under, ( rnd, xz, dist ) => {

		const s = site( xz ), y = s.y.toVar(), top = beachTop( u, s.hard ).toVar();
		const thin = smoothstep( v.underRange, v.underRange.mul( 0.6 ), dist ).toVar();
		const open = smoothstep( top.mul( 1.05 ), top.mul( 1.05 ).add( 2 ), y ).mul( smoothstep( 0.95, 0.6, s.slope ) ).mul( s.dry ).mul( snowCover( u, y, s.slope, s.temp, s.curv, float( 0 ) ).oneMinus() ).toVar();
		if ( terrain.trails ) open.mulAssign( terrain.trails.clear( xz, 0.2, 1.1 ) );
		If( open.greaterThan( 0.05 ).and( thin.greaterThan( 0 ) ), () => {

			if ( debris ) { const d = debris.ground.site( xz ); open.mulAssign( smoothstep( 0.65, 1, d.above ).mul( 0.85 ).oneMinus() ); }
			if ( terrain.contact ) open.mulAssign( smoothstep( 0, 0.25, terrain.contact( xz ).x ) );
			const wood = forestDensity( u, y, s.slope, s.moist, s.temp, s.curv, top ).toVar(), wet = s.moist.add( u.moisture.sub( 0.5 ) ).add( s.curv.sub( 0.5 ).mul( 0.5 ) ).toVar();
			const patch = simplex( xz.div( 13 ), 61 ).x.mul( 0.6 ).add( simplex( xz.div( 4.3 ), 62 ).x.mul( 0.4 ) ).toVar();
			share( { s, y, wood, wet, patch, rnd, open, place( name, chance, size ) {

				If( rnd( 41 ).lessThan( chance.mul( open ).mul( v.underDensity ).mul( thin.mul( 0.7 ).add( 0.3 ) ) ), () => {

					const p = vec3( xz.x, clip.heightExact( xz, s.lv ).sub( s.slope.mul( 0.12 ).add( 0.02 ) ), xz.y ).toVar();
					If( visible( p, 2.4, 1.05 ), () => {

						const value = vec4( p, pack( size.mul( rnd( 42 ).mul( 0.7 ).add( 0.7 ) ).mul( thin.mul( 0.8 ).add( 0.2 ) ), rnd( 43 ) ) ).toVar();
						If( dist.lessThan( v.plant.mul( 1.1 ) ), () => { append( byName[ name ], value ); } );
						If( dist.greaterThan( v.plant.mul( 0.9 ) ), () => { append( byName[ name + 'Far' ], value ); } );

					} );

				} );

			} } );

		} );

	} );
	const temperate = u.desert.oneMinus();
	const kFerns = under( CELL.fern, ( { wood, wet, patch, rnd, place } ) => {

		const c = smoothstep( 0.15, 0.55, wood ).mul( smoothstep( 0.25, 0.5, wet ) ).mul( smoothstep( - 0.4, 0.25, patch.add( wet.sub( 0.5 ) ) ) ).mul( temperate ).mul( 0.72 );
		If( rnd( 40 ).lessThan( 0.55 ), () => { place( 'fernA', c, float( 1.45 ) ); } ).Else( () => { place( 'fernB', c, float( 1.6 ) ); } );

	} );
	const kBushes = under( CELL.bush, ( { s, y, wood, wet, patch, rnd, place } ) => {

		const edge = smoothstep( 0.03, 0.2, wood ).mul( smoothstep( 0.95, 0.45, wood ) ).toVar(), alt = y.div( max( u.treeLine, 1 ) );
		If( rnd( 40 ).lessThan( mix( float( 0.72 ), float( 0.2 ), u.desert ) ), () => {

			place( 'bush', edge.mul( 0.5 ).add( smoothstep( 0.5, 0.75, wet ).mul( smoothstep( 0.1, 0.5, patch ) ).mul( 0.3 ) ).add( wood.mul( 0.07 ) ).mul( smoothstep( 1.1, 0.85, alt ) ).mul( mix( float( 1 ), float( 0.35 ), u.desert ) ).mul( smoothstep( 0, 0.2, u.trees ) ), mix( float( 0.75 ), float( 0.55 ), u.desert ) );

		} ).Else( () => {

			place( 'shrub', smoothstep( 0.1, 0.5, patch ).mul( smoothstep( 0.7, 0.4, wet ).mul( 0.5 ).add( u.desert.mul( 0.4 ) ) ).mul( wood.oneMinus() ).mul( smoothstep( 1.35, 1.1, alt ) ), float( 0.7 ) );

		} );

	} );

	// ------------------------------------------------------------ materials
	const rotY = ( p, a ) => { const c = cos( a ), s = sin( a ); return vec3( p.x.mul( c ).add( p.z.mul( s ) ), p.y, p.z.mul( c ).sub( p.x.mul( s ) ) ); };
	const ign = () => fract( fract( dot( screenCoordinate.xy, vec2( 0.06711056, 0.00583715 ) ) ).mul( 52.9829189 ) );
	const land = ( p ) => varying( clip.sample( clip.light, p.xz ).xy, 'vLand' ); // terrain's sun shadow and sky view at the plant's foot
	const hsl = ( c, rnd ) => c.mul( mix( vec3( 0.82, 0.86, 0.8 ), vec3( 1.2, 1.12, 1.05 ), rnd ) );

	function foliage( d, { fade = null, bark = null, leafy = null, color, normal, tint, translucency = 0.22, position, far = false, crown = null, cut = 0.42, normals } ) {

		const inst = list.element( instanceIndex.add( uint( d.base ) ) ).toVar();
		const m = new THREE.MeshPhysicalNodeMaterial( { side: THREE.DoubleSide, roughness: 0.9, specularIntensity: 0.12 } );
		const scale = floor( inst.w ).div( 100 ), turn = fract( inst.w ).div( 0.98 );
		const vRnd = varying( fract( turn.mul( 37.7 ) ), 'vRnd' ), vDist = varying( length( inst.xz.sub( v.cam.xz ) ), 'vPlantDist' ), vLight = land( inst ), vCloud = clouds ? varying( clouds.shadowAt( inst.xyz ), 'vCloud' ) : float( 1 );
		const s = position( inst, scale, turn );
		m.positionNode = s.world;
		const vUv = varying( s.uv, 'vCardUv' ), vRound = s.round ? varying( s.round, 'vRound' ) : null, vU = varying( s.U, 'vCardU' ), vD = varying( s.D, 'vCardD' ), vPart = bark ? varying( attribute( 'part', 'float' ), 'vPart' ) : null;
		const nrmOut = property( 'vec3', 'plantN' ), aoOut = property( 'float', 'plantAO' ), glow = property( 'vec3', 'plantGlow' );
		m.colorNode = Fn( () => {

			const c = texture( color, vUv ).toVar(), n = texture( normal, vUv ).xyz.toVar();
			const wood = vPart ? vPart.greaterThan( 0.5 ).toVar() : null, bc = vec3( 0 ).toVar(), bn = vec3( 0, 1, 0 ).toVar();
			if ( vPart ) {

				const layer = int( max( vPart.add( 0.5 ), 1 ) ).sub( 1 );
				bc.assign( texture( bark.color, vUv ).depth( layer ).rgb );
				const t = texture( bark.normal, vUv ).depth( layer ).xy.mul( 2 ).sub( 1 );
				// bark has no card axes; its tangent frame comes from how the texture lies on the surface
				const px = dFdx( positionWorld ), py = dFdy( positionWorld ), ux = dFdx( vUv ), uy = dFdy( vUv ), det = ux.x.mul( uy.y ).sub( uy.x.mul( ux.y ) );
				const T = px.mul( uy.y ).sub( py.mul( ux.y ) ).mul( sign( det ) ), B = py.mul( ux.x ).sub( px.mul( uy.x ) ).mul( sign( det ) ), nn = normalize( vD );
				bn.assign( normalize( nn.add( T.div( length( T ).add( 1e-6 ) ).mul( t.x ) ).add( B.div( length( B ).add( 1e-6 ) ).mul( t.y.negate() ) ) ) );
				c.a.assign( select( wood, 1, c.a ) );

			}
			c.a.mulAssign( smoothstep( 40, 400, vDist ).mul( far ? 0.12 : 0.3 ).add( 1 ) ); // keep thin foliage from vanishing as mips average it away
			// cards seen edge-on are the giveaway of card trees, so they thin out and leave the view to the others
			if ( ( crown && ! far ) || leafy ) { const e = smoothstep( 0.04, 0.3, abs( dot( normalize( cameraPosition.sub( positionWorld ) ), normalize( vD ) ) ) ); c.a.mulAssign( wood ? select( wood, 1, e ) : e ); }
			c.a.lessThan( cut ).discard();
			if ( bark || leafy ) { const nigh = smoothstep( 0.9, 3.2, length( cameraPosition.sub( positionWorld ) ) ), t = ign(); ( wood ? t.greaterThan( nigh ).and( wood.not() ) : t.greaterThan( nigh ) ).discard(); } // leaves in your face dissolve
			if ( fade ) { // cross-fade between levels of detail: `fade[ 0 ]` is where this one begins, `fade[ 1 ]` where it ends

				const t = ign(), f = ( r ) => smoothstep( r.mul( 0.9 ), r.mul( 1.1 ), vDist );
				if ( fade[ 0 ] ) t.greaterThan( f( fade[ 0 ] ) ).discard();
				if ( fade[ 1 ] ) t.lessThanEqual( f( fade[ 1 ] ) ).discard();

			}
			const xy = n.xy.mul( 2 ).sub( 1 ), z = sqrt( max( float( 1 ).sub( dot( xy, xy ) ), 0.05 ) );
			const D = normalize( vD ).mul( select( frontFacing, 1, - 1 ) ), V = cross( normalize( vD ), normalize( vU ) );
			const leaf = normalize( vU ).mul( xy.x ).add( V.mul( xy.y ) ).add( D.mul( z ) );
			nrmOut.assign( normalize( normals( leaf, vRound ) ) );
			const facing = nrmOut.y.toVar(); // before bark replaces it
			if ( wood ) { nrmOut.assign( select( wood, bn, nrmOut ) ); n.z.assign( select( wood, 0.8, n.z ) ); }
			aoOut.assign( ( crown ? pow( n.z, 1.5 ) : n.z.mul( 0.4 ).add( 0.6 ) ).mul( vLight.y ) );
			const albedo = hsl( tint( c.rgb, vRnd, n.z ), vRnd ).mul( crown ? n.z.mul( 0.55 ).add( 0.5 ) : n.z.mul( 0.25 ).add( 0.75 ) ).toVar(); // inner crown darker
			if ( wood ) albedo.assign( select( wood, bc.mul( 1.15 ), albedo ) );
			// rain darkens and glosses, snow settles on whatever faces up
			albedo.mulAssign( mix( float( 1 ), float( wood ? 0.62 : 0.78 ), u.rainWet ) );
			const load = smoothstep( 0.05, 0.45, u.snowfall.mul( 1.2 ).sub( smoothstep( 0.85, 0.05, ( wood ? select( wood, nrmOut.y, facing ) : facing ).add( vRnd.sub( 0.5 ).mul( 0.2 ) ) ) ).add( n.z.sub( 0.6 ).mul( 0.5 ) ) ).mul( smoothstep( 0, 0.12, u.snowfall ) ).toVar();
			albedo.assign( mix( albedo, vec3( u.palette.snow ), load.mul( crown ? ( far ? 0.55 : 0.7 ) : 0.8 ) ) );
			// sunlight through the leaves, strongest looking towards the sun
			const view = normalize( cameraPosition.sub( positionWorld ) );
			const through = pow( saturate( dot( view.negate(), v.sun ) ), 3 ).mul( 0.9 ).add( saturate( dot( nrmOut, v.sun ).negate() ).mul( 0.45 ) );
			glow.assign( albedo.mul( vec3( v.sunColor ) ).mul( through ).mul( vLight.x ).mul( vCloud ).mul( n.z ).mul( translucency ).mul( load.oneMinus() ) );
			if ( wood ) glow.mulAssign( select( wood, 0, 1 ) );
			return vec4( albedo, 1 );

		} )();
		m.roughnessNode = mix( float( 0.9 ), float( 0.42 ), u.rainWet );
		m.specularIntensityNode = mix( float( 0.12 ), float( 0.55 ), u.rainWet );
		m.normalNode = normalize( cameraViewMatrix.mul( vec4( nrmOut, 0 ) ).xyz );
		m.aoNode = aoOut;
		m.emissiveNode = glow;
		m.receivedShadowNode = Fn( ( [ shadow ] ) => shadow.mul( vLight.x ) );
		// shadow pass: same cut-out, no lighting
		m.maskShadowNode = vPart ? texture( color, vUv ).a.greaterThan( 0.4 ).or( vPart.greaterThan( 0.5 ) ) : texture( color, vUv ).a.greaterThan( 0.4 );
		const mesh = new THREE.Mesh( d.geometry, m );
		mesh.name = d.name;
		mesh.frustumCulled = false;
		group.add( mesh );
		return mesh;

	}

	const sway = ( p, inst, h ) => { // gusts travel downwind; tips move most

		const g = sin( time.mul( 1.1 ).sub( dot( inst.xz, v.windDir ).mul( 0.05 ) ) ).mul( 0.6 ).add( sin( time.mul( 2.7 ).add( inst.x.mul( 0.7 ) ).add( inst.z ) ).mul( 0.4 ) ).add( 0.7 );
		return p.add( vec3( v.windDir.x, 0, v.windDir.y ).mul( g.mul( h.mul( h ) ).mul( v.wind ) ) );

	};
	const leafTint = ( mean, k ) => ( c, rnd, ao ) => { // foliage takes the preset's forest colour; bark keeps its own

		const green = smoothstep( 0.9, 1.15, c.g.div( max( c.r, 1e-3 ) ) );
		return mix( c.mul( 1.2 ), c.div( vec3( ...mean ) ).mul( vec3( u.palette.forest ) ).mul( k ), green );

	};
	const tints = [ leafTint( [ 0.1115, 0.1378, 0.0433 ], 2.1 ), leafTint( [ 0.0762, 0.0843, 0.0259 ], 2.5 ) ];

	A.trees.forEach( ( T, i ) => {

		const nearD = byName[ [ 'fir', 'broadleaf' ][ i ] ], farD = byName[ [ 'firFar', 'broadleafFar' ][ i ] ];
		const crownY = i ? 0.55 : 0.5;
		const near = foliage( nearD, { fade: [ v.hero, v.near ], color: T.color, normal: T.normal, tint: tints[ i ], crown: true,
			position: ( inst, scale, turn ) => {

				const a = turn.mul( Math.PI * 2 ), p = positionGeometry, h = p.y.div( T.height );
				const world = sway( rotY( p, a ).mul( scale ), inst, h.mul( 0.32 ) ).add( inst.xyz );
				return { world, uv: uv(), U: rotY( attribute( 'cardU', 'vec3' ), a ), D: rotY( normalGeometry, a ), round: rotY( vec3( p.x.div( T.radius ), h.sub( crownY ).mul( 1.3 ), p.z.div( T.radius ) ), a ) };

			}, normals: ( leaf, round ) => mix( leaf, normalize( round.add( vec3( 0, 0.12, 0 ) ) ), 0.62 ) } );
		near.castShadow = true;
		near.receiveShadow = true;

		// up close
		const C = A.heroes[ i ], hero = foliage( byName[ [ 'firHero', 'broadleafHero' ][ i ] ], { fade: [ null, v.hero ], color: C.color, normal: C.normal, bark: { color: A.barkC, normal: A.barkN }, tint: tints[ i ], crown: true, translucency: 0.34,
			position: ( inst, scale, turn ) => {

				const a = turn.mul( Math.PI * 2 ), p = positionGeometry, h = p.y.div( T.height ), leaf = attribute( 'part', 'float' ).lessThan( 0.5 );
				const q = rotY( p, a ).mul( scale ).toVar(), gust = v.wind.mul( select( leaf, 0.035, 0 ) ), k = time.mul( 4.2 ).add( inst.x ).add( dot( p, vec3( 1.9, 1.3, 2.3 ) ) );
				const world = sway( q, inst, h.mul( 0.32 ) ).add( inst.xyz ).add( vec3( sin( k ), sin( k.mul( 1.31 ).add( 2 ) ), sin( k.mul( 0.83 ).add( 4 ) ) ).mul( gust ) );
				return { world, uv: uv(), U: rotY( attribute( 'cardU', 'vec3' ).add( vec3( 1e-4, 0, 1e-4 ) ), a ), D: rotY( normalGeometry, a ), round: rotY( vec3( p.x.div( T.radius ), h.sub( crownY ).mul( 1.3 ), p.z.div( T.radius ) ), a ) };

			}, normals: ( leaf, round ) => mix( leaf, normalize( round.add( vec3( 0, 0.12, 0 ) ) ), 0.5 ) } );
		hero.castShadow = hero.receiveShadow = true;

		foliage( farD, { fade: [ v.near, null ], color: T.farColor, normal: T.farNormal, tint: tints[ i ], crown: true, far: true, cut: 0.4,
			position: ( inst, scale, turn ) => {

				const to = v.cam.sub( inst.xyz ), flat = normalize( vec3( to.x, 0, to.z ) ).toVar(), side = vec3( flat.z, 0, flat.x.negate() ).toVar();
				// lean back when seen from above, so the crown keeps its area
				const down = normalize( to ).y, up = normalize( vec3( flat.x.mul( down ).mul( - 0.8 ), sqrt( max( float( 1 ).sub( down.mul( down ).mul( 0.64 ) ), 0.1 ) ), flat.z.mul( down ).mul( - 0.8 ) ) ).toVar();
				const p = positionGeometry, mirror = select( fract( turn.mul( 9.3 ) ).greaterThan( 0.5 ), 1, - 1 );
				const world = inst.xyz.add( side.mul( p.x.mul( T.radius ).mul( scale ) ) ).add( up.mul( p.y.mul( T.height ).mul( scale ) ) );
				const u4 = uv(), ux = u4.x.sub( 0.5 ).mul( mirror ).add( 0.5 ).mul( 0.25 ).add( floor( turn.mul( 4 ) ).mul( 0.25 ) );
				return { world, uv: vec2( ux, u4.y ), U: side.mul( mirror ), D: flat, round: side.mul( p.x ).add( vec3( 0, p.y.sub( crownY ).mul( 1.6 ), 0 ) ).add( flat.mul( 0.55 ) ) };

			}, normals: ( leaf, round ) => mix( leaf, normalize( round ), 0.5 ) } );

	} );

	// undergrowth: its own colours, pulled part of the way towards the landscape's
	PLANTS.forEach( ( name, i ) => {

		const P = A.under[ name ], fern = i < 2, mean = [ [ 0.0675, 0.1025, 0.0128 ], [ 0.0675, 0.1025, 0.0128 ], [ 0.17, 0.2, 0.06 ], [ 0.1556, 0.1044, 0.0518 ] ][ i ];
		const tint = ( c, rnd ) => {

			const own = c.div( vec3( ...mean ) ), leafy = smoothstep( 0.8, 1.05, c.g.div( max( c.r, 1e-3 ) ) );
			const hue = i === 3 ? mix( vec3( u.palette.grassDry ), vec3( u.palette.grass ), rnd.mul( 0.5 ) ) : mix( vec3( u.palette.forest ).mul( 2.6 ), vec3( u.palette.grass ), fern ? rnd.mul( 0.5 ) : rnd.mul( 0.6 ).add( 0.2 ) );
			return i === 3 ? own.mul( hue ).mul( 0.9 ) : mix( c.mul( 0.9 ), own.mul( hue ).mul( fern ? 1.05 : 0.85 ), leafy );

		};
		for ( const far of [ false, true ] ) {

			const mesh = foliage( byName[ name + ( far ? 'Far' : '' ) ], { fade: far ? [ v.plant, null ] : [ null, v.plant ], color: A.underC, normal: A.underN, cut: 0.38, tint, leafy: ! fern && ! far, translucency: fern ? 0.4 : 0.3,
				position: ( inst, scale, turn ) => {

					const a = turn.mul( Math.PI * 2 ), p = positionGeometry, h = p.y.div( P.height );
					const world = sway( rotY( p, a ).mul( scale ), inst, h.mul( fern ? 0.16 : 0.24 ) ).add( inst.xyz );
					return { world, uv: uv(), U: rotY( attribute( 'cardU', 'vec3' ), a ), D: rotY( normalGeometry, a ), round: rotY( vec3( p.x.div( P.radius ), h.mul( 0.8 ).add( 0.25 ), p.z.div( P.radius ) ), a ) };

				}, normals: ( leaf, round ) => mix( leaf, normalize( round ), far ? 0.75 : 0.5 ) } );
			mesh.receiveShadow = true;
			mesh.castShadow = ! far && ! fern;

		}

	} );

	// grass takes the ground's own colour and normal, so blades grow out of the turf instead of standing on it
	const grass = foliage( byName.grass, { color: A.grassC, normal: A.grassN, cut: 0.35, translucency: 0.2,
		tint: ( c, rnd, ao ) => {

			const g = c.div( vec3( 0.12, 0.1167, 0.0376 ) );
			return mix( vec3( 1 ), g, 0.6 ).mul( mix( vec3( u.palette.grass ), vec3( u.palette.grassDry ), saturate( rnd.mul( 0.9 ).sub( u.moisture.mul( 0.45 ) ) ) ) ).mul( ao.mul( 0.5 ).add( 0.62 ) );

		},
		position: ( inst, scale, turn ) => {

			const a = turn.mul( Math.PI * 2 ), p = positionGeometry, t = uv();
			const world = sway( rotY( p, a ).mul( scale ), inst, p.y.mul( scale ).mul( 0.75 ) ).add( inst.xyz );
			return { world, uv: vec2( t.x.add( floor( fract( turn.mul( 11.3 ) ).mul( 4 ) ) ).mul( 0.25 ), t.y ), U: rotY( attribute( 'cardU', 'vec3' ), a ), D: rotY( normalGeometry, a ), round: vec3( 0, 1, 0 ) };

		}, normals: ( leaf ) => vec3( leaf.x.mul( 0.35 ), 1, leaf.z.mul( 0.35 ) ) } );
	grass.receiveShadow = true;
	grass.layers.set( 0 );

	const state = { trees: true, grass: true, under: true };
	const m4 = new THREE.Matrix4();
	return {
		group, uniforms: v, draws, args: argAttr, canopy: canopy.at, wantCanopy: false,
		setSun( dir, color, intensity ) { v.sun.value.copy( dir ); v.sunColor.value.copy( color ).multiplyScalar( intensity / Math.PI ); },
		setWind( speed, angle ) { v.wind.value = Math.min( speed / 9, 2.4 ); v.windDir.value.set( Math.cos( angle ), Math.sin( angle ) ); },
		regenerate() { canopy.stale = true; },
		update( camera ) {

			v.cam.value.copy( camera.position );
			v.viewProj.value.copy( m4.multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse ) );
			renderer.compute( reset );
			const cc = canopy.center.value;
			if ( this.wantCanopy && ! terrain.clip.locked && ( Math.hypot( cc.x - camera.position.x, cc.y - camera.position.z ) > 3 || canopy.stale ) ) {

				canopy.stale = ! state.trees || terrain.clip.u.floorLevel.value > 0;
				cc.set( camera.position.x, camera.position.z );
				renderer.compute( canopy.kList ); renderer.compute( canopy.kMap );

			}
			if ( terrain.clip.locked ) return;
			if ( state.trees && u.trees.value > 0 ) renderer.compute( kTrees );
			if ( state.under && camera.position.y - terrain.height( camera.position.x, camera.position.z, 0 ) < 140 ) { if ( u.desert.value < 1 ) renderer.compute( kFerns ); renderer.compute( kBushes ); }
			if ( state.grass && u.grass.value > 0 && camera.position.y - terrain.height( camera.position.x, camera.position.z, 0 ) < 120 ) renderer.compute( kGrass );

		},
		gui( parent ) {

			const f = parent.addFolder( 'Plants' ).close();
			f.add( state, 'trees' ).name( 'Trees' ); f.add( state, 'under' ).name( 'Ferns & bushes' ); f.add( state, 'grass' ).name( 'Grass' );
			f.add( v.density, 'value', 0, 1.2, 0.01 ).name( 'Tree density' );
			f.add( v.treeScale, 'value', 0.3, 2.5, 0.05 ).name( 'Tree size' );
			f.add( v.underDensity, 'value', 0, 1.6, 0.01 ).name( 'Fern & bush density' );
			f.add( v.hero, 'value', 0, R.hero * 2, 1 ).name( 'Close-up trees up to (m)' );
			f.add( v.near, 'value', 20, R.near * 1.5, 1 ).name( 'Detailed trees up to (m)' );
			f.add( v.grassDensity, 'value', 0, 1, 0.01 ).name( 'Grass density' );

		},
	};

}
