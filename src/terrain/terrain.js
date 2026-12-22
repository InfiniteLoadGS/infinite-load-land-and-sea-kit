// Terrain: one object that owns the whole system. Typical use:
//
//   const terrain = new Terrain( renderer, { quality: 'high' } );
//   await terrain.load( onStatus );                       // textures
//   await terrain.generate( TERRAIN_PRESETS.Alpine );     // heights, erosion, first tiles
//   scene.add( terrain.createMesh( { water, haze } ) );
//   each frame: terrain.update( camera, dt );
//   terrain.height( x, z )                                // place things on it
//
// Coupling to an ocean is one function, terrain.seabedNode( xz ): the ground height under a point, for TSL.

import * as THREE from 'three/webgpu';
import { Fn, float, int, uint, vec2, vec4, uniform, instancedArray, instanceIndex, select, globalId, computeKernel, texture, floor, max, abs } from 'three/tsl';
import { HeightField } from './height.js';
import { ErosionRegion } from './erosion.js';
import { TerrainClipmap } from './clipmap.js';
import { TerrainLOD } from './lod.js';
import { TerrainQueries } from './queries.js';
import { FLOOD, createTerrainMaterial, createTerrainUniforms, applyBiome } from './material.js';
import { Trails, MATCH_STYLE } from '../trails/trails.js';
import { findPlaces } from '../trails/places.js';
import { createRivers } from './river.js';
import { loadTerrainTextures } from './textures.js';

export const QUALITY = {
	low: { resolution: 512, texel: 0.5, stride: 1, levels: 9, detail: 110, region: 1024, textures: 512, pages: 16 },
	medium: { resolution: 512, texel: 0.5, stride: 1, levels: 9, detail: 150, region: 1024, textures: 1024, pages: 24 },
	high: { resolution: 1024, texel: 0.25, stride: 2, levels: 10, detail: 160, region: 2048, textures: 1024, pages: 16 },
};

const OVERVIEW = 256, OVERVIEW_CELL = 94;

export class Terrain {

	constructor( renderer, { quality = 'high', harbour = new THREE.Vector2( 128, - 208 ), regionSize = 8192, config = {}, trails = true } = {} ) {

		this.renderer = renderer;
		this.config = { ...QUALITY[ quality ], ...config };
		const c = this.config;
		this.harbour = harbour; // the world point that must end up in deep water, a few hundred metres off a shore
		this.field = new HeightField();
		this.region = new ErosionRegion( renderer, this.field, { resolution: c.region, size: regionSize } );
		this.trails = trails ? new Trails( renderer, { size: 3584, texel: quality === 'low' ? 3.5 : 2 } ) : null;
		this.clip = new TerrainClipmap( renderer, this.field, this.region, { resolution: c.resolution, levels: c.levels, texel: c.texel, trails: this.trails } );
		this.lod = new TerrainLOD( this.clip, { stride: c.stride, detail: c.detail } );
		this.queries = new TerrainQueries( renderer, this.clip );
		this.uniforms = createTerrainUniforms();
		this.landDirection = new THREE.Vector2( 0, - 1 ); // from the harbour towards the best mountain
		this.preset = null;
		this.busy = false;
		this.version = 0;
		this.listeners = [];

		this._over = instancedArray( OVERVIEW * OVERVIEW, 'float' );
		this._overCenter = uniform( new THREE.Vector2() );
		this._kOver = computeKernel( Fn( () => {

			const xz = vec2( float( globalId.x ), float( globalId.y ) ).sub( OVERVIEW / 2 ).mul( OVERVIEW_CELL ).add( this._overCenter );
			this._over.element( int( globalId.y ).mul( OVERVIEW ).add( int( globalId.x ) ) ).assign( this.field.coarse( xz, float( OVERVIEW_CELL * 1.5 ) ).x );

		} )(), [ 8, 8, 1 ] );

	}

	async load( onStatus ) { this.textures = await loadTerrainTextures( this.renderer, this.config.textures, onStatus ); }

	/**
	 * Build a world. Shape changes need this; biome and palette changes are live (applyBiome).
	 * The old terrain stays on screen until the new one is ready.
	 */
	async generate( preset, { onStatus = () => {}, camera = null, tick = () => new Promise( ( r ) => setTimeout( r, 0 ) ) } = {} ) {

		if ( this.busy ) { this._again = [ preset, { onStatus, camera, tick } ]; return; }
		this.busy = true;
		this.clip.locked = true;
		this.preset = preset;
		const f = this.field;
		f.set( preset.shape );
		applyBiome( this.uniforms, preset );

		onStatus( 'Surveying the coast…' );
		await this._findHarbour();
		await tick();

		// erosion region: the harbour near one edge, most of the land it looks at inside
		const R = this.region.size, cell = R / this.region.M * 8, d = this.landDirection;
		this.regionCenter = new THREE.Vector2( Math.round( ( this.harbour.x + d.x * R * 0.27 ) / cell ) * cell, Math.round( ( this.harbour.y + d.y * R * 0.27 ) / cell ) * cell );
		if ( preset.erosion.intensity > 0 && preset.erosion.iterations > 0 ) {

			await this.region.run( this.regionCenter, preset.erosion, async ( p ) => {

				onStatus( `Eroding the land… ${ Math.round( p * 100 ) } %` );
				await tick();

			} );

		} else this.region.u.active.value = 0;

		if ( this.trails ) { onStatus( 'Finding the paths…' ); await this.buildTrails( tick ); }

		onStatus( 'Building tiles…' );
		this.clip.invalidate();
		this.queries.invalidate();
		this.clip.locked = false;
		this.busy = false;
		this.version ++;
		if ( camera ) await this.fill( camera, onStatus, tick );
		for ( const l of this.listeners ) l();
		if ( this._again ) { const a = this._again; this._again = null; return this.generate( ...a ); }

	}

	// Survey the land around the landing, then let the trails system work out its routes. The tiles are made afterwards, with the paths in them.
	async buildTrails( tick = async () => {} ) {

		const N = 448, C = 8, d = this.landDirection, { trails, clip, renderer } = this, MAX = 32768;
		if ( ! this._survey ) {

			const grid = instancedArray( N * N, 'vec2' ), pts = instancedArray( MAX, 'vec2' ), res = instancedArray( MAX, 'vec4' ), origin = uniform( new THREE.Vector2() );
			const near = ( L ) => L.river.greaterThan( 0.4 );
			const kGrid = computeKernel( Fn( () => {

				const xz = vec2( float( globalId.x ), float( globalId.y ) ).mul( C ).add( origin ).toVar(), L = clip.landAt( xz, float( 1 ) );
				// a stream thinner than a cell must still form an unbroken line of wet cells
				grid.element( int( globalId.y ).mul( N ).add( int( globalId.x ) ) ).assign( vec2( L.h, select( near( L ).and( L.x.mul( L.half ).lessThan( L.half.add( C * 0.62 ) ) ), 1, 0 ) ) );

			} )(), [ 8, 8, 1 ] );
			const kPts = Fn( () => {

				const p = pts.element( instanceIndex ).toVar(), L = clip.landAt( p, float( 0.7 ) );
				res.element( instanceIndex ).assign( vec4( L.h, L.water, select( near( L ), L.x, 9 ), L.half ) );

			} )().compute( MAX, [ 64 ] );
			this._survey = { grid, pts, res, origin, kGrid, kPts };

		}
		const S = this._survey, read = async ( b ) => new Float32Array( await renderer.getArrayBufferAsync( b.value ) );
		const cx = Math.round( ( this.harbour.x + d.x * 1150 ) / 16 ) * 16, cz = Math.round( ( this.harbour.y + d.y * 1150 ) / 16 ) * 16, ox = cx - N * C / 2, oz = cz - N * C / 2;
		const river = await this.findRiver(), p = this.preset;
		await trails.build( {
			center: { x: cx, z: cz }, seed: p.shape.seed, style: MATCH_STYLE[ p.label ] ?? 'Forest trail', tick,
			grid: async () => { S.origin.value.set( ox, oz ); renderer.compute( S.kGrid, [ N / 8, N / 8, 1 ] ); const g = await read( S.grid ), h = new Float32Array( N * N ), wet = new Uint8Array( N * N ); for ( let i = 0; i < N * N; i ++ ) { h[ i ] = g[ i * 2 ]; wet[ i ] = g[ i * 2 + 1 ]; } return { n: N, cell: C, ox, oz, h, wet }; },
			points: async ( xz ) => {

				const out = new Float32Array( xz.length * 2 );
				for ( let o = 0; o < xz.length / 2; o += MAX ) { const n = Math.min( MAX, xz.length / 2 - o ); S.pts.value.array.set( xz.subarray( o * 2, ( o + n ) * 2 ) ); S.pts.value.needsUpdate = true; renderer.compute( S.kPts ); out.set( ( await read( S.res ) ).subarray( 0, n * 4 ), o * 4 ); }
				return out;

			},
			places: ( land ) => findPlaces( land, { harbour: this.harbour, direction: d, river, treeLine: p.biome.treeLine, count: trails.settings.count } ),
		} );
	}

	/** After changing trails.settings: new routes in the same land. */
	async rebuildTrails( position, onStatus = () => {}, tick = () => new Promise( ( r ) => setTimeout( r, 0 ) ) ) {

		if ( this.busy || ! this.trails ) return false;
		this.busy = true; onStatus( 'Finding the paths…' ); await tick();
		await this.buildTrails( tick );
		this.clip.invalidate(); this.queries.invalidate();
		await this.fill( position, onStatus, tick );
		this.busy = false; this.version ++;
		return true;

	}

	async fill( position, onStatus = () => {}, tick = async () => {} ) {

		await this.clip.fill( position, async ( p ) => { onStatus( `Building tiles… ${ Math.round( p * 100 ) } %` ); await tick(); }, this.config.pages );
		await this.queries.sync( position );

	}

	// Each seed is a different endless map. Read back a 24 km overview, find open water of a good depth with a shore a few
	// hundred metres away and mountains behind it, and shift the map so that spot sits under the boat.
	async _findHarbour() {

		const f = this.field, M = OVERVIEW, C = OVERVIEW_CELL;
		f.offset.value.set( 0, 0 );
		this._overCenter.value.set( 0, 0 );
		this.renderer.compute( this._kOver, [ M / 8, M / 8, 1 ] );
		const h = new Float32Array( await this.renderer.getArrayBufferAsync( this._over.value ) );
		let maxH = 0, best = null;
		for ( const v of h ) maxH = Math.max( maxH, v );
		const rings = [];
		for ( let dy = - 48; dy <= 48; dy += 2 ) for ( let dx = - 48; dx <= 48; dx += 2 ) { const r = Math.hypot( dx, dy ) * C; if ( r > 0 && r < 4500 ) rings.push( [ dx, dy, r ] ); }
		rings.sort( ( a, b ) => a[ 2 ] - b[ 2 ] );
		for ( let j = 50; j < M - 50; j += 2 ) for ( let i = 50; i < M - 50; i += 2 ) {

			const z = h[ j * M + i ];
			if ( z > - 11 || z < - 60 ) continue;
			let shore = Infinity, land = 0, peak = 0, px = 0, py = 0, cx = 0, cy = 0, n = 0;
			for ( const [ dx, dy, r ] of rings ) {

				const v = h[ ( j + dy ) * M + i + dx ];
				if ( v > 0.5 ) { if ( shore === Infinity ) { shore = r; if ( r < 330 ) break; } if ( r < 3000 ) land ++; const s = v / ( 900 + r ); if ( s > peak ) { peak = s; px = dx; py = dy; } cx += dx / r; cy += dy / r; }
				if ( r < 3000 ) n ++;

			}
			if ( shore < 330 || shore > 1100 ) continue;
			const frac = land / n;
			const score = peak * 3 / ( maxH / 2000 + 0.05 ) - Math.abs( frac - 0.45 ) * 0.8 - Math.abs( shore - 480 ) / 1500 - Math.hypot( i - M / 2, j - M / 2 ) / M * 0.2;
			if ( ! best || score > best.score ) best = { score, i, j, px, py, cx, cy, shore };

		}
		if ( ! best ) best = { i: M / 2, j: M / 2, px: 0, py: - 1, cx: 0, cy: - 1, shore: 0 }; // all sea or all land: take the middle
		this.landDirection.set( best.px, best.py ).normalize().add( new THREE.Vector2( best.cx, best.cy ).normalize() ).normalize();
		f.offset.value.set( Math.round( ( best.i - M / 2 ) * C - this.harbour.x ), Math.round( ( best.j - M / 2 ) * C - this.harbour.y ) );
		this.maxHeight = maxH * 1.15 + 60;
		this.clip.u.maxHeight.value = this.maxHeight;
		this.lod.maxY = this.maxHeight;
		this.found = best;

	}

	createMesh( { water, haze, shadow = true } = {} ) {

		const material = createTerrainMaterial( this, { water, haze } );
		const mesh = new THREE.Mesh( this.lod.geometry, material );
		mesh.name = 'Terrain';
		mesh.frustumCulled = false;
		mesh.receiveShadow = shadow;
		this.mesh = mesh;
		return mesh;

	}

	// the streams and rivers of the home region
	createRivers( { water } = {} ) { return ( this.rivers = createRivers( this, { water } ) ); }

	// ground height for shaders (one filtered tap): the ocean's seabed
	seabedNode( xz ) { return this.clip.sample( this.clip.attr, xz ).z; }

	setSun( direction ) { this.clip.setSun( direction ); }

	height( x, z, fallback ) { return this.queries.height( x, z, fallback ); }
	riverDepth( x, z ) { const d = this.queries.riverDepth( x, z ); return d + this.uniforms.flood.value * FLOOD * Math.min( 1, Math.max( 0, ( d + 2.2 ) / 1.6 ) ); }
	normal( x, z, out ) { return this.queries.normal( x, z, out ); }

	update( camera, dt = 1 / 60 ) {

		this.clip.update( camera.position, this.config.pages, dt );
		if ( ! this.clip.locked ) this.queries.update( camera.position );
		this.lod.update( camera, this.queries.height( camera.position.x, camera.position.z, 0 ) );

	}

	/** The best stretch of river near the harbour: { x, z, y } where to stand and { tx, tz, ty } upstream, or null. */
	async findRiver() {

		const K = 384, C = 8, d = this.landDirection, { region } = this;
		if ( ! this._kRiver ) {

			this._river = instancedArray( K * K, 'vec4' );
			this._riverOrigin = uniform( new THREE.Vector2() );
			this._kRiver = computeKernel( Fn( () => {

				const xz = vec2( float( globalId.x ), float( globalId.y ) ).mul( C ).add( this._riverOrigin ).toVar(), r = region.riverAt( xz ).toVar();
				const o = texture( region.river, region.uv( xz ) ).level( 0 ).yz;
				this._river.element( int( globalId.y ).mul( K ).add( int( globalId.x ) ) ).assign( vec4( r.x.mul( r.w ), o, r.z ) );

			} )(), [ 8, 8, 1 ] );

		}
		const ox = this.harbour.x + d.x * 1500 - K * C / 2, oz = this.harbour.y + d.y * 1500 - K * C / 2;
		this._riverOrigin.value.set( ox, oz );
		this.renderer.compute( this._kRiver, [ K / 8, K / 8, 1 ] );
		const b = new Float32Array( await this.renderer.getArrayBufferAsync( this._river.value ) ), on = [];
		if ( region.u.active.value > 0 && this.field.u.streams.value > 0 ) for ( let j = 0; j < K; j ++ ) for ( let i = 0; i < K; i ++ ) {

			const k = ( j * K + i ) * 4, dist = Math.hypot( b[ k + 1 ], b[ k + 2 ] );
			if ( b[ k ] > 0.33 && dist < C * 0.8 && b[ k + 3 ] > 3 ) on.push( { x: ox + i * C + b[ k + 1 ], z: oz + j * C + b[ k + 2 ], y: b[ k + 3 ], f: b[ k ] } );

		}
		let best = null;
		for ( let n = 0; n < on.length; n += Math.max( 1, Math.floor( on.length / 1200 ) ) ) {

			const p = on[ n ];
			for ( const q of on ) {

				const l = Math.hypot( q.x - p.x, q.z - p.z ), rise = ( q.y - p.y ) / l;
				if ( l < 28 || l > 44 || rise < 0.005 ) continue;
				const score = Math.min( p.f, 0.6 ) * 2 - Math.abs( rise - 0.07 ) * 5 - Math.max( 0, p.y - 120 ) / 200;
				if ( ! best || score > best.score ) best = { score, x: p.x, z: p.z, y: p.y, tx: q.x, tz: q.z, ty: q.y };

			}

		}
		return best;

	}

	onRegenerated( fn ) { this.listeners.push( fn ); }

}
