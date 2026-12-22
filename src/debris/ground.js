// What the debris system needs to know about the land, and two ways to provide it.
//
// A "ground" is an object with:
//   site( xz, fine )   TSL: { y, slope, gx, gz, above, curv, flow, sediment, forest, hard, moist, mask } at a world point
//   height( xz )       TSL: exact ground height
//   light( xz )        TSL: vec2( sun visibility, sky visibility ), or null
//   heightAt( x, z )   CPU height, for collisions and the CPU fallback
//   siteAt( x, z )     CPU version of site(), for the fallback
//   seed, palette ( rock, pebbles, sand, soil, snow uniforms ), snowLine, snowAmount, moisture, detail ( optional rock texture )
//
// terrainGround()   joins the system to this project's terrain: erosion, rivers, sediment, forest, everything
// heightmapGround() is for any other project: a height texture is enough; flow, sediment and mask textures are optional

import * as THREE from 'three/webgpu';
import { Fn, float, int, vec2, vec4, uniform, texture, instancedArray, computeKernel, globalId, abs, max, ceil, floor, length, select, normalize, smoothstep, mix } from 'three/tsl';
import { forestDensity, beachTop } from '../terrain/material.js';

const ABOVE = [ 11, 26 ]; // metres uphill at which "is there a cliff above me?" is asked

export function terrainGround( renderer, terrain ) {

	const { clip, region, uniforms: u, queries } = terrain;
	// Biome data is always read from one fixed level that covers the whole placement range. If it came from the level that suits
	// the camera distance, rocks would appear and vanish as you walk.
	const fixed = Math.min( clip.L - 1, Math.max( 0, Math.ceil( Math.log2( 760 / ( clip.cover * clip.t0 ) ) ) ) );
	const level = max( float( fixed ), ceil( clip.u.floorLevel ) );
	const height = ( xz ) => clip.heightExact( xz, floor( clip.levelAt( xz ) ) );

	const site = ( xz ) => {

		const a = clip.fetch( clip.attr, xz, level ).toVar(), k = clip.fetch( clip.mask, xz, level ).toVar();
		const g = clip.sample( clip.attr, xz ).xy.toVar(); // the finest slope, so nothing rests on a crag
		const uv = region.uv( xz ), d = abs( uv.sub( 0.5 ) ), inside = region.u.active.mul( select( max( d.x, d.y ).lessThan( 0.499 ), 1, 0 ) );
		const e = texture( region.aux, uv ).level( 0 ).mul( inside ).toVar();
		const sl = length( a.xy ).toVar(), up = a.xy.div( max( sl, 1e-3 ) ).toVar();
		const above = max( length( clip.fetch( clip.attr, xz.add( up.mul( ABOVE[ 0 ] ) ), level ).xy ), length( clip.fetch( clip.attr, xz.add( up.mul( ABOVE[ 1 ] ) ), level ).xy ) ).toVar();
		return { y: a.z, slope: max( sl, length( g ) ).toVar(), gx: g.x, gz: g.y, above, curv: k.x, moist: k.y, hard: k.w, flow: e.x, sediment: e.y, mask: float( 1 ), trail: terrain.trails ? terrain.trails.field( xz ).zw.toVar() : null,
			forest: forestDensity( u, a.z, sl, k.y, k.z, k.x, beachTop( u, k.w ) ).toVar() };

	};

	// CPU fallback only: biome data at 4 m, read back around the camera
	const K = 160, C = 4;
	let grid = null;
	const cpu = () => {

		if ( grid ) return grid;
		const bufA = instancedArray( K * K, 'vec4' ), bufB = instancedArray( K * K, 'vec4' ), origin = uniform( new THREE.Vector2() );
		const kernel = computeKernel( Fn( () => {

			const s = site( vec2( float( globalId.x ), float( globalId.y ) ).mul( C ).add( origin ).toVar() ), i = int( globalId.y ).mul( K ).add( int( globalId.x ) );
			bufA.element( i ).assign( vec4( s.flow, s.sediment, s.forest, s.hard ) );
			bufB.element( i ).assign( vec4( s.slope, s.above, s.curv, s.y ) );

		} )(), [ 8, 8, 1 ] );
		return ( grid = { bufA, bufB, origin, kernel, a: null, b: null, x: 0, z: 0 } );

	};
	return {
		site, height, seed: terrain.field.u.seed, palette: u.palette, snowLine: u.snowLine, snowAmount: u.snowAmount, snowfall: u.snowfall, wetness: u.rainWet, moisture: u.moisture, detail: terrain.textures.albedo, detailLayer: 3,
		view: clip.u.view, ready: () => ! clip.locked && clip.u.floorLevel.value <= fixed,
		light: ( xz ) => clip.sample( clip.light, xz ).xy,
		heightAt: ( x, z ) => queries.height( x, z, - 100 ),
		async prepare( cam ) {

			const g = cpu(), x = Math.round( cam.x / 32 ) * 32 - K * C / 2, z = Math.round( cam.z / 32 ) * 32 - K * C / 2;
			g.origin.value.set( x, z );
			renderer.compute( g.kernel, [ K / 8, K / 8, 1 ] );
			const [ a, b ] = await Promise.all( [ renderer.getArrayBufferAsync( g.bufA.value ), renderer.getArrayBufferAsync( g.bufB.value ) ] );
			g.a = new Float32Array( a ); g.b = new Float32Array( b ); g.x = x; g.z = z;

		},
		trailAt: ( x, z ) => terrain.trails ? terrain.trails.distance( x, z ) : 14,
		siteAt( x, z ) {

			const g = grid;
			if ( ! g || ! g.a ) return null;
			const fx = ( x - g.x ) / C, fz = ( z - g.z ) / C, i = Math.floor( fx ), j = Math.floor( fz );
			if ( i < 0 || j < 0 || i >= K - 1 || j >= K - 1 ) return null;
			const p = fx - i, q = fz - j, at = ( d, ch ) => { const k = ( j * K + i ) * 4 + ch; return ( d[ k ] * ( 1 - p ) + d[ k + 4 ] * p ) * ( 1 - q ) + ( d[ k + K * 4 ] * ( 1 - p ) + d[ k + K * 4 + 4 ] * p ) * q; };
			const h = queries.height( x, z, - 100 );
			return { y: at( g.b, 3 ), slope: at( g.b, 0 ), above: at( g.b, 1 ), curv: at( g.b, 2 ), flow: at( g.a, 0 ), sediment: at( g.a, 1 ), forest: at( g.a, 2 ), hard: at( g.a, 3 ), mask: 1,
				gx: queries.height( x + 0.5, z, h ) - queries.height( x - 0.5, z, h ), gz: queries.height( x, z + 0.5, h ) - queries.height( x, z - 0.5, h ) };

		},
	};

}

/**
 * Any heightmap. Height in metres = texel.r · heightScale + heightOffset, centred on the origin and `size` metres wide.
 * data: the same heights as a Float32Array ( n × n, metres ), for collisions.
 * cpuMaps: the same optional maps as arrays { flow, sediment, forest, mask }, only needed for the CPU fallback.
 * flow, sediment, forest, mask: optional textures over the same square, 0..1 in the red channel. mask 0 = keep clear (roads).
 */
export function heightmapGround( { texture: map, data, size, heightScale = 1, heightOffset = 0, sea = 0, flow = null, sediment = null, forest = null, mask = null, cpuMaps = {}, seed = 1, palette = {}, snowLine = 1e5, moisture = 0.5 } ) {

	const n = Math.round( Math.sqrt( data.length ) ), e = size / n;
	const uv = ( xz ) => xz.div( size ).add( 0.5 );
	const height = ( xz ) => texture( map, uv( xz ) ).level( 0 ).r.mul( heightScale ).add( heightOffset ).sub( sea );
	const grad = ( xz ) => vec2( height( xz.add( vec2( e, 0 ) ) ).sub( height( xz.sub( vec2( e, 0 ) ) ) ), height( xz.add( vec2( 0, e ) ) ).sub( height( xz.sub( vec2( 0, e ) ) ) ) ).div( e * 2 );
	const opt = ( t, xz, d ) => t ? texture( t, uv( xz ) ).level( 0 ).r : float( d );
	const heightAt = ( x, z ) => {

		const fx = Math.min( n - 1.001, Math.max( 0, ( x / size + 0.5 ) * n - 0.5 ) ), fz = Math.min( n - 1.001, Math.max( 0, ( z / size + 0.5 ) * n - 0.5 ) ), i = fx | 0, j = fz | 0, p = fx - i, q = fz - j, k = j * n + i;
		return ( data[ k ] * ( 1 - p ) + data[ k + 1 ] * p ) * ( 1 - q ) + ( data[ k + n ] * ( 1 - p ) + data[ k + n + 1 ] * p ) * q - sea;

	};
	const slopeAt = ( x, z ) => { const gx = ( heightAt( x + e, z ) - heightAt( x - e, z ) ) / ( 2 * e ), gz = ( heightAt( x, z + e ) - heightAt( x, z - e ) ) / ( 2 * e ); return { gx, gz, s: Math.hypot( gx, gz ) }; };
	const colour = ( v, d ) => uniform( new THREE.Color( v || d ) );
	return {
		height, heightAt, light: null, seed: uniform( seed ), snowLine: uniform( snowLine ), snowAmount: uniform( 1 ), moisture: uniform( moisture ), ready: () => true, view: null, detail: null,
		palette: { rock: colour( palette.rock, '#837d75' ), pebbles: colour( palette.pebbles, '#8b8680' ), sand: colour( palette.sand, '#cdb68a' ), soil: colour( palette.soil, '#6d5a41' ), snow: colour( palette.snow, '#eef3fa' ), grass: colour( palette.grass, '#66752f' ) },
		site( xz ) {

			const g = grad( xz ).toVar(), sl = length( g ).toVar(), up = g.div( max( sl, 1e-3 ) ).toVar(), y = height( xz ).toVar(), inside = select( max( abs( xz.x ), abs( xz.y ) ).lessThan( size / 2 - 2 ), 1, 0 );
			const ring = height( xz.add( vec2( 6, 0 ) ) ).add( height( xz.sub( vec2( 6, 0 ) ) ) ).add( height( xz.add( vec2( 0, 6 ) ) ) ).add( height( xz.sub( vec2( 0, 6 ) ) ) ).mul( 0.25 ).sub( y );
			return { y, slope: sl, gx: g.x, gz: g.y, above: max( length( grad( xz.add( up.mul( ABOVE[ 0 ] ) ) ) ), length( grad( xz.add( up.mul( ABOVE[ 1 ] ) ) ) ) ).toVar(), curv: ring.mul( 0.25 ).add( 0.5 ).saturate(), hard: float( 0.55 ), moist: float( 0.5 ),
				flow: opt( flow, xz, 0 ), sediment: opt( sediment, xz, 0 ).mul( 3 ), forest: opt( forest, xz, 0 ), mask: opt( mask, xz, 1 ).mul( inside ) };

		},
		async prepare() {},
		siteAt( x, z ) {

			const cell = Math.min( n - 1, Math.max( 0, Math.floor( ( z / size + 0.5 ) * n ) ) ) * n + Math.min( n - 1, Math.max( 0, Math.floor( ( x / size + 0.5 ) * n ) ) );
			const from = ( a, d ) => a ? a[ cell * Math.round( a.length / ( n * n ) ) ] / ( a instanceof Float32Array ? 1 : 255 ) : d;
			if ( Math.max( Math.abs( x ), Math.abs( z ) ) > size / 2 - 2 ) return null;
			const g = slopeAt( x, z ), ux = g.gx / Math.max( g.s, 1e-3 ), uz = g.gz / Math.max( g.s, 1e-3 ), y = heightAt( x, z );
			const ring = ( heightAt( x + 6, z ) + heightAt( x - 6, z ) + heightAt( x, z + 6 ) + heightAt( x, z - 6 ) ) / 4 - y;
			return { y, slope: g.s, gx: g.gx, gz: g.gz, above: Math.max( slopeAt( x + ux * ABOVE[ 0 ], z + uz * ABOVE[ 0 ] ).s, slopeAt( x + ux * ABOVE[ 1 ], z + uz * ABOVE[ 1 ] ).s ), curv: Math.min( 1, Math.max( 0, ring * 0.25 + 0.5 ) ), hard: 0.55, flow: from( cpuMaps.flow, 0 ), sediment: from( cpuMaps.sediment, 0 ) * 3, forest: from( cpuMaps.forest, 0 ), mask: from( cpuMaps.mask, 1 ) };

		},
	};

}
