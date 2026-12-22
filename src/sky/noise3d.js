// Tiling noise volumes for the clouds, generated once on the GPU.
//
//   shape   Perlin-Worley: billowing lumps on a connected base (Schneider 2015), one repeat = a few kilometres
//   detail  Worley at higher frequency, used to eat into the edges
//   map     2D, seen from above: where clouds gather (r), how tall they grow (g), high wisps (b), fine breakup (a)

import * as THREE from 'three/webgpu';
import { Fn, Loop, float, int, uint, vec2, vec3, vec4, ivec3, uvec2, uvec3, globalId, computeKernel, textureStore, abs, clamp, dot, floor, fract, length, max, min, mix, saturate, smoothstep, sqrt } from 'three/tsl';

// PCG 3D hash of an integer cell, wrapped so the pattern repeats every `period` cells
const hash3 = /*@__PURE__*/ Fn( ( [ c, period ] ) => {

	const q = c.sub( floor( c.div( period ) ).mul( period ) );
	const v = uvec3( uint( q.x ), uint( q.y ), uint( q.z ) ).mul( uint( 1664525 ) ).add( uint( 1013904223 ) ).toVar();
	v.x.addAssign( v.y.mul( v.z ) ); v.y.addAssign( v.z.mul( v.x ) ); v.z.addAssign( v.x.mul( v.y ) );
	v.assign( v.bitXor( v.shiftRight( uvec3( 16 ) ) ) );
	v.x.addAssign( v.y.mul( v.z ) ); v.y.addAssign( v.z.mul( v.x ) ); v.z.addAssign( v.x.mul( v.y ) );
	return vec3( v.bitAnd( uint( 65535 ) ) ).div( 65535 );

} );
const perlin = /*@__PURE__*/ Fn( ( [ p, period ] ) => { // −1..1

	const i = floor( p ).toVar(), f = p.sub( i ).toVar(), w = f.mul( f ).mul( f ).mul( f.mul( f.mul( 6 ).sub( 15 ) ).add( 10 ) ).toVar();
	const g = ( x, y, z ) => dot( hash3( i.add( vec3( x, y, z ) ), period ).mul( 2 ).sub( 1 ), f.sub( vec3( x, y, z ) ) );
	return mix( mix( mix( g( 0, 0, 0 ), g( 1, 0, 0 ), w.x ), mix( g( 0, 1, 0 ), g( 1, 1, 0 ), w.x ), w.y ), mix( mix( g( 0, 0, 1 ), g( 1, 0, 1 ), w.x ), mix( g( 0, 1, 1 ), g( 1, 1, 1 ), w.x ), w.y ), w.z );

} );
const worley = /*@__PURE__*/ Fn( ( [ p, period ] ) => { // 1 at cell centres, 0 between

	const i = floor( p ).toVar(), f = p.sub( i ).toVar(), d = float( 1 ).toVar();
	Loop( { start: int( 0 ), end: int( 27 ), type: 'int', condition: '<' }, ( { i: k } ) => {

		const o = vec3( float( k.mod( 3 ) ), float( k.div( 3 ).mod( 3 ) ), float( k.div( 9 ) ) ).sub( 1 ).toVar(), r = o.add( hash3( i.add( o ), period ) ).sub( f );
		d.assign( min( d, dot( r, r ) ) );

	} );
	return sqrt( d ).oneMinus();

} );
const worleyFbm = ( p, f ) => worley( p.mul( f ), float( f ) ).mul( 0.625 ).add( worley( p.mul( f * 2 ), float( f * 2 ) ).mul( 0.25 ) ).add( worley( p.mul( f * 4 ), float( f * 4 ) ).mul( 0.125 ) );
const perlinFbm = ( p, f, n ) => { let s = float( 0 ), a = 1; for ( let o = 0; o < n; o ++ ) { s = s.add( perlin( p.mul( f << o ), float( f << o ) ).mul( a ) ); a *= 0.55; } return s; };

export function createCloudNoise( renderer, { shape = 128, detail = 32, map = 512 } = {} ) {

	const vol = ( n, name ) => { const t = new THREE.Storage3DTexture( n, n, n ); t.type = THREE.UnsignedByteType; t.format = THREE.RGBAFormat; t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping; t.minFilter = t.magFilter = THREE.LinearFilter; t.generateMipmaps = false; t.name = name; return t; };
	const out = { shape: vol( shape, 'clouds.shape' ), detail: vol( detail, 'clouds.detail' ) };
	const m = out.map = new THREE.StorageTexture( map, map );
	m.type = THREE.UnsignedByteType; m.wrapS = m.wrapT = THREE.RepeatWrapping; m.minFilter = THREE.LinearMipmapLinearFilter; m.magFilter = THREE.LinearFilter; m.generateMipmaps = true; m.name = 'clouds.map';
	const remap = ( v, a, b ) => v.sub( a ).div( b.sub( a ) );

	renderer.compute( computeKernel( Fn( () => {

		const p = vec3( globalId ).add( 0.5 ).div( shape ).toVar();
		const pf = abs( perlinFbm( p, 4, 4 ).mul( 0.5 ).add( 1 ).sub( 1 ).mul( 1.6 ) ); // billows: creases where the noise changes sign
		const w = worleyFbm( p, 4 ).toVar(), pw = mix( w, 1, saturate( pf.oneMinus().mul( 0.75 ) ) );
		const s = saturate( remap( pw, worleyFbm( p, 8 ).mul( 0.55 ).add( 0.12 ), float( 1 ) ) );
		textureStore( out.shape, uvec3( globalId ), vec4( s, w, 0, 1 ) ).toWriteOnly();

	} )(), [ 4, 4, 4 ] ), [ shape / 4, shape / 4, shape / 4 ] );

	renderer.compute( computeKernel( Fn( () => {

		textureStore( out.detail, uvec3( globalId ), vec4( worleyFbm( vec3( globalId ).add( 0.5 ).div( detail ).toVar(), 3 ), 0, 0, 1 ) ).toWriteOnly();

	} )(), [ 4, 4, 4 ] ), [ detail / 4, detail / 4, detail / 4 ] );

	renderer.compute( computeKernel( Fn( () => {

		const q = vec2( float( globalId.x ), float( globalId.y ) ).add( 0.5 ).div( map ).toVar(), at = ( z ) => vec3( q, z ).toVar();
		const gather = perlinFbm( at( 0.13 ), 5, 5 ).mul( 0.85 ).add( 0.5 ), cells = worleyFbm( at( 0.4 ), 9 ).sub( 0.5 ).mul( 0.45 );
		const tall = perlinFbm( at( 0.71 ), 3, 3 ).mul( 0.9 ).add( 0.5 );
		// high ice cloud: streaks combed out by the wind up there
		const bend = perlinFbm( at( 0.3 ), 4, 3 ).mul( 0.09 ), c = vec3( q.x.add( bend ), q.y.add( bend.mul( 0.6 ) ), 0.55 ).toVar();
		const streak = perlin( c.mul( vec3( 6, 34, 7 ) ).toVar(), vec3( 6, 34, 7 ) ).mul( 0.6 ).add( perlin( c.mul( vec3( 14, 92, 7 ) ).toVar(), vec3( 14, 92, 7 ) ).mul( 0.35 ) ).add( perlinFbm( at( 0.9 ), 5, 4 ).mul( 0.75 ) );
		const fine = perlinFbm( at( 0.21 ), 24, 4 ).mul( 0.7 ).add( 0.5 );
		textureStore( out.map, uvec2( globalId.xy ), saturate( vec4( gather.add( cells ), tall, streak.add( 0.35 ), fine ) ) ).toWriteOnly();

	} )(), [ 8, 8, 1 ] ), [ map / 8, map / 8, 1 ] );
	return out;

}
