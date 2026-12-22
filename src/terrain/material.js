// Terrain surface material (TSL, physically based).
//
// Per pixel:
//   1. read slope, height, curvature, noise, sun shadow and sky visibility from the clipmap
//   2. rules turn those into weights for eight layers, painted in order: soil and grass, then beach and riverbeds,
//      scree, bare rock, and snow on top
//   3. the three strongest layers are sampled. Each uses triplanar projection, but a plane is only fetched when it
//      matters, so flat ground costs one projection and only cliffs cost three
//   4. the layers are blended by their photo height maps, so pebbles poke through sand instead of cross-fading
//   5. textures are sampled at two scales four times apart, picked by distance, which keeps detail at a constant
//      size on screen and hides tiling from ankle height to the horizon
//   6. wet sand by the sea, damp riverbeds, caustics under water

import * as THREE from 'three/webgpu';
import { Fn, If, float, int, vec2, vec3, vec4, uniform, property, texture, positionWorld, cameraPosition, cameraViewMatrix, time,
	abs, clamp, dFdx, dFdy, dot, exp, exp2, floor, fract, length, log2, max, min, mix, mx_worley_noise_float, mx_noise_float, normalize, pow, saturate, select, sin, smoothstep, fwidth } from 'three/tsl';
import { simplex, hash21 } from './noise.js';
import { LAYERS, TILE } from './textures.js';

const [ SAND, GRASS, SOIL, ROCK, STRATA, SCREE, SNOW, PEBBLES ] = LAYERS.map( ( _, i ) => i );

export function createTerrainUniforms() {

	const u = { palette: {}, debugView: uniform( 0 ), caustics: uniform( 1 ), textureStrength: uniform( 1 ), normalStrength: uniform( 1 ), macro: uniform( 1 ), shadowStrength: uniform( 1 ), aoStrength: uniform( 1 ), textureScale: uniform( 1 ), treeRange: uniform( 2600 ),
		// weather (sky/weather.js): connectWeather() replaces these with the live values
		rainWet: uniform( 0 ), puddles: uniform( 0 ), snowfall: uniform( 0 ), raining: uniform( 0 ), flood: uniform( 0 ) };
	for ( const k of [ ...LAYERS, 'forest', 'grassDry' ] ) u.palette[ k ] = uniform( new THREE.Color() );
	for ( const k of [ 'beach', 'snowLine', 'snowAmount', 'treeLine', 'trees', 'grass', 'moisture', 'rockSlope', 'desert', 'wetness', 'strata', 'broadleaf', 'rocks' ] ) u[ k ] = uniform( 0 );
	return u;

}

// the weather's ground values, shared by land, rivers, plants and rocks. Call before their materials are made
export function connectWeather( u, g ) { u.rainWet = g.wetness; u.puddles = g.puddles; u.snowfall = g.snow; u.raining = g.rain; u.flood = g.flood; }
export const FLOOD = 0.38; // metres a river rises in heavy rain

export function applyBiome( u, preset ) {

	for ( const k in preset.biome ) if ( u[ k ] ) u[ k ].value = preset.biome[ k ];
	for ( const k in preset.palette ) u.palette[ k ].value.set( preset.palette[ k ] );

}

// 0..1: how wooded a place is. Shared by the ground shader (forest floor near, canopy colour far) and the tree placement.
export const forestDensity = ( u, y, slope, moist, temp, curv, beachTop ) => {

	const wet = moist.add( u.moisture.sub( 0.5 ) ).add( curv.sub( 0.5 ).mul( 0.3 ) );
	return smoothstep( 0.62, 0.8, wet.mul( 0.75 ).add( u.trees.mul( 0.55 ) ) )
		.mul( smoothstep( u.treeLine.add( temp.sub( 0.5 ).mul( 190 ) ), u.treeLine.mul( 0.8 ).add( temp.sub( 0.5 ).mul( 190 ) ), y ) )
		.mul( smoothstep( 0.85, 0.6, slope ) ).mul( smoothstep( beachTop.add( 1 ), beachTop.add( 5 ), y ) ).mul( smoothstep( 0, 0.05, u.trees ) );

};
// Fresh snow from the weather: flat ground first, then slopes, patchy while it is thin. Below the tide line it melts.
export const freshSnow = ( u, y, slope, temp ) => smoothstep( 0, 0.42, u.snowfall.mul( 1.5 ).sub( slope.mul( 0.55 ) ).sub( temp.mul( 0.42 ) ) ).mul( smoothstep( 0.5, 1.6, y ) ).mul( smoothstep( 1.5, 1.05, slope ) );
export const snowCover = ( u, y, slope, temp, curv, northness ) => max( freshSnow( u, y, slope, temp ), oldSnow( u, y, slope, temp, curv, northness ) );
const oldSnow = ( u, y, slope, temp, curv, northness ) => smoothstep( - 90, 110, y.sub( u.snowLine ).add( temp.sub( 0.5 ).mul( 340 ) ).add( northness.mul( 90 ) ).add( curv.sub( 0.5 ).mul( 160 ) ) )
	.mul( smoothstep( 1.6, 1, slope.sub( curv.sub( 0.5 ).mul( 0.5 ) ) ) ).mul( u.snowAmount );
export const beachTop = ( u, hard ) => u.beach.mul( hard.mul( 1.1 ).add( 0.45 ) );

export function createTerrainMaterial( terrain, { water = null } = {} ) {

	const { clip, region, lod, textures, uniforms: u } = terrain;
	const m = new THREE.MeshStandardNodeMaterial( { metalness: 0 } );
	m.name = 'Terrain';
	m.positionNode = lod.createPositionNode();

	// results of the surface function, read by the lighting stages below
	const outN = property( 'vec3', 'tNormal' ), outR = property( 'float', 'tRough' ), outAO = property( 'float', 'tAO' ), outS = property( 'float', 'tSun' ), outE = property( 'vec3', 'tEmit' );

	const mudOf = terrain.trails ? terrain.trails.u.mud : float( 0 );
	const surface = Fn( () => {

		const P = positionWorld.toVar(), y = P.y;
		const lv = clip.levelAt( P.xz ).toVar();
		const a = clip.sampleSmooth( clip.attr, P.xz, lv ).toVar(), k = clip.sampleSmooth( clip.mask, P.xz, lv ).toVar(), li = clip.sampleSmooth( clip.light, P.xz, lv ).toVar();
		const aux = texture( region.aux, region.uv( P.xz ) ).toVar();
		aux.mulAssign( region.u.active.mul( select( abs( region.uv( P.xz ).x.sub( 0.5 ) ).max( abs( region.uv( P.xz ).y.sub( 0.5 ) ) ).lessThan( 0.499 ), 1, 0 ) ) );
		const slope = length( a.xy ).toVar(), N0 = normalize( vec3( a.x.negate(), 1, a.y.negate() ) ).toVar();
		const curv = k.x, moist = k.y, temp = k.z, hard = k.w, flow = aux.x;
		const dist = length( cameraPosition.sub( P ) ).toVar();
		const dPx = dFdx( P ).toVar(), dPy = dFdy( P ).toVar();

		// ------------------------------------------------ 2. where each layer goes
		const w = LAYERS.map( () => float( 0 ).toVar() );
		const cover = ( layer, amount ) => { const t = saturate( amount ).toVar(); w.forEach( ( x ) => x.mulAssign( t.oneMinus() ) ); w[ layer ].addAssign( t ); };
		const top = beachTop( u, hard ).toVar();
		const rs = u.rockSlope;
		const forest = forestDensity( u, y, slope, moist, temp, curv, top ).toVar();
		const alt = y.div( max( u.treeLine, 1 ) ).toVar();

		w[ SOIL ].assign( 1 );
		cover( SAND, u.desert.mul( smoothstep( 0.42, 0.2, slope.add( hard.sub( 0.5 ).mul( 0.25 ) ) ) ) );
		const lush = moist.add( u.moisture ).add( curv.sub( 0.5 ).mul( 0.35 ) ).add( flow.mul( 0.25 ) ).sub( max( alt.sub( 1 ), 0 ).mul( 0.9 ) ).toVar();
		cover( GRASS, u.grass.mul( smoothstep( 0.42, 0.72, lush ) ).mul( smoothstep( rs.mul( 1.05 ), rs.mul( 0.62 ), slope.add( hard.sub( 0.5 ).mul( 0.3 ) ) ) ).mul( forest.mul( 0.8 ).oneMinus() ) );
		// rubble aprons: ground that levels out below something steep
		const uphill = a.xy.div( max( slope, 1e-3 ) ), look = ( d ) => length( clip.sample( clip.attr, P.xz.add( uphill.mul( d ) ) ).xy );
		const below = smoothstep( 0.62, 1.02, max( look( 11 ), look( 26 ) ) ).mul( smoothstep( 0.98, 0.5, slope ) ).mul( smoothstep( 0.44, 0.6, curv ).mul( 0.5 ).add( 0.5 ) ).toVar();
		cover( SCREE, below.mul( smoothstep( 0.25, 0.6, hard ).mul( 0.5 ).add( 0.4 ) ).mul( forest.mul( 0.75 ).oneMinus() ) );
		cover( SCREE, smoothstep( rs.mul( 0.62 ), rs.mul( 0.95 ), slope.add( hard.sub( 0.5 ).mul( 0.35 ) ) ).mul( smoothstep( 0.35, 1.05, alt.add( u.desert.mul( 0.6 ) ) ).mul( 0.85 ).add( 0.1 ) ) );
		cover( SCREE, smoothstep( 1.02, 1.35, alt ).mul( 0.7 ).mul( smoothstep( 0.35, 0.6, hard ) ) );
		cover( PEBBLES, smoothstep( 0.3, 0.46, flow ).mul( smoothstep( 0.5, 0.25, slope ) ).mul( smoothstep( top, top.add( 4 ), y ) ).mul( 0.95 ) ); // stream beds
		cover( PEBBLES, smoothstep( - 0.75, - 0.15, a.w ).mul( smoothstep( 0.9, 0.5, slope ) ) );
		cover( SAND, smoothstep( top.mul( 1.25 ), top.mul( 0.8 ), y ).mul( smoothstep( 0.55, 0.32, slope ) ) );
		cover( PEBBLES, smoothstep( top.mul( 0.8 ), top.mul( 0.35 ), y ).mul( smoothstep( 0.52, 0.66, hard ) ).mul( smoothstep( - 9, - 3, y ) ).mul( u.desert.oneMinus() ) );
		// big stones and logs: loose material gathers against them, and the ground darkens where they touch it
		const touch = float( 0 ).toVar();
		if ( terrain.contact ) If( dist.lessThan( 90 ), () => {

			const q = terrain.contact( P.xz ).toVar(), near = smoothstep( 90, 60, dist );
			touch.assign( smoothstep( min( q.y.mul( 0.32 ), 0.55 ), - 0.1, q.x ).mul( near ) );
			const pile = smoothstep( q.y.mul( 0.55 ).add( 0.15 ), 0, q.x.add( hard.sub( 0.5 ).mul( 0.5 ) ) ).mul( near ).mul( smoothstep( top, top.add( 1 ), y ) );
			cover( SOIL, pile.mul( 0.45 ) );
			cover( SCREE, pile.mul( pile ).mul( 0.6 ) );

		} );
		const rock = smoothstep( rs.mul( 0.88 ), rs.mul( 1.22 ), slope.add( hard.sub( 0.5 ).mul( 0.4 ) ).sub( curv.sub( 0.5 ).mul( 0.35 ) ) ).toVar();
		cover( ROCK, rock );
		cover( STRATA, rock.mul( smoothstep( rs.mul( 1.05 ), rs.mul( 1.5 ), slope ) ).mul( u.strata ) );
		// paths (trails/trails.js): packed earth in the middle, thinning out to nothing, with a grassy strip between the wheels of a road
		const worn = float( 0 ).toVar(), rut = float( 0 ).toVar(), dish = vec2( 0 ).toVar();
		if ( terrain.trails ) {

			const tr = terrain.trails, tf = tr.field( P.xz ).toVar();
			If( tf.z.lessThan( tf.w.mul( 2 ).add( 3 ) ), () => {

				const px = length( dPx ).add( length( dPy ) ).mul( 0.5 ).toVar(), e = tf.z.div( tf.w ).toVar(); // 0 middle, 1 edge
				const n = simplex( P.xz.mul( 1.35 ), 140 ).x.mul( 0.6 ).add( simplex( P.xz.mul( 4.1 ), 141 ).x.mul( 0.4 ) ).mul( smoothstep( 90, 30, dist ) ).toVar();
				const blur = px.div( tf.w ).mul( 0.7 ).toVar(), road = smoothstep( 1.05, 1.3, tf.w.div( max( tr.u.width, 0.1 ) ) ).toVar();
				worn.assign( smoothstep( float( 1.32 ).add( blur ), float( 0.62 ).sub( blur ), e.add( n.mul( 0.3 ) ) ).mul( min( tf.w.mul( 2.2 ).div( px ), 1 ) ) ); // from far away it covers only part of a pixel
				const strip = smoothstep( 0.3, 0.1, e.add( n.mul( 0.1 ) ) ).mul( road ).mul( tr.u.strip ).toVar();
				rut.assign( smoothstep( 0.26, 0.06, abs( e.sub( 0.62 ) ) ).mul( road ).mul( smoothstep( 40, 20, dist ) ) );
				worn.assign( worn.mul( strip.mul( 0.72 ).oneMinus() ).mul( tr.u.wear ).mul( smoothstep( - 0.02, - 0.25, a.w ) ).min( 1 ) );
				// trodden ground is slightly hollow; wheels press two grooves
				const toMid = tf.xy.div( max( tf.z, 0.05 ) );
				dish.assign( toMid.mul( smoothstep( 1.5, 0.8, e ).mul( smoothstep( 0.1, 0.55, e ) ).mul( 0.17 ).mul( road.oneMinus() ).add( smoothstep( 0.3, 0.12, abs( e.sub( 0.8 ) ) ).sub( smoothstep( 0.3, 0.12, abs( e.sub( 0.44 ) ) ) ).mul( road ).mul( 0.22 ) ) ).mul( smoothstep( 60, 25, dist ) ).mul( tr.u.wear.min( 1 ) ) );
				const keep = smoothstep( 0.25, 0.7, w[ SAND ] ).mul( 0.35 ).oneMinus();
				cover( SOIL, worn.mul( 0.96 ).mul( keep ) );
				cover( PEBBLES, worn.mul( smoothstep( 0.1, 0.75, n.add( hard.sub( 0.5 ) ) ).mul( 0.3 ).add( smoothstep( 0.75, 1.1, alt ).mul( 0.35 ) ) ).mul( keep ) ); // gravel, more of it up high

			} );

		}
		const snow = snowCover( u, y, slope, temp, curv, N0.z.negate() ).mul( smoothstep( - 0.05, - 0.45, a.w ) ).mul( worn.mul( smoothstep( 1, 0.45, u.snowfall ).mul( 0.35 ).add( 0.24 ) ).oneMinus() ).toVar(); // feet keep thin snow off
		cover( SNOW, snow );

		// ------------------------------------------------ 3. the three strongest
		const id = [ int( 0 ).toVar(), int( 0 ).toVar(), int( 0 ).toVar() ], v = [ float( 0 ).toVar(), float( 0 ).toVar(), float( 0 ).toVar() ];
		w.forEach( ( x, i ) => {

			If( x.greaterThan( v[ 0 ] ), () => { v[ 2 ].assign( v[ 1 ] ); id[ 2 ].assign( id[ 1 ] ); v[ 1 ].assign( v[ 0 ] ); id[ 1 ].assign( id[ 0 ] ); v[ 0 ].assign( x ); id[ 0 ].assign( i ); } )
				.ElseIf( x.greaterThan( v[ 1 ] ), () => { v[ 2 ].assign( v[ 1 ] ); id[ 2 ].assign( id[ 1 ] ); v[ 1 ].assign( x ); id[ 1 ].assign( i ); } )
				.ElseIf( x.greaterThan( v[ 2 ] ), () => { v[ 2 ].assign( x ); id[ 2 ].assign( i ); } );

		} );

		const dry = saturate( float( 1.05 ).sub( lush.mul( 0.75 ) ).add( temp.sub( 0.5 ).mul( 0.6 ) ) ).toVar();
		const pal = u.palette;
		const tintOf = ( i ) => {

			const c = vec3( pal.sand ).toVar(), tile = float( TILE[ 0 ] ).toVar();
			const list = [ pal.sand, mix( vec3( pal.grass ), vec3( pal.grassDry ), dry ), pal.soil, pal.rock, pal.strata, pal.scree, pal.snow, pal.pebbles ];
			list.forEach( ( x, n ) => { if ( n ) If( i.equal( n ), () => { c.assign( vec3( x ) ); tile.assign( TILE[ n ] ); } ); } );
			return { c, tile };

		};

		// projection weights: sharp, so most pixels need a single plane
		const tw = pow( abs( N0 ), vec3( 5 ) ).toVar();
		tw.assign( max( tw.sub( 0.03 ), 0 ) );
		tw.divAssign( tw.x.add( tw.y ).add( tw.z ) );

		const fs = max( log2( max( dist, 1 ).div( 22 ) ).mul( 0.5 ), 0 ).toVar(), s0 = exp2( floor( fs ).mul( 2 ) ).toVar(), sb = smoothstep( 0.35, 0.95, fract( fs ) ).toVar();
		const sampleAt = ( i, tile, scale, amount, col, nrm ) => {

			const inv = float( 1 ).div( tile.mul( scale ).mul( u.textureScale ) ).toVar();
			const plane = ( weight, uvOf, bend ) => If( weight.greaterThan( 0 ), () => {

				const q = uvOf( P ).mul( inv ), gx = uvOf( dPx ).mul( inv ), gy = uvOf( dPy ).mul( inv ), f = weight.mul( amount ).toVar();
				col.addAssign( texture( textures.albedo, q ).depth( i ).grad( gx, gy ).mul( f ) );
				const n = texture( textures.normal, q ).depth( i ).grad( gx, gy ).xy.mul( 2 ).sub( 1 );
				nrm.addAssign( bend( n ).mul( f ) );

			} );
			plane( tw.y, ( p ) => p.xz, ( n ) => vec3( n.x, 0, n.y.negate() ) );
			plane( tw.x, ( p ) => vec2( p.z, p.y.negate() ), ( n ) => vec3( 0, n.y, n.x ) );
			plane( tw.z, ( p ) => vec2( p.x, p.y.negate() ), ( n ) => vec3( n.x, n.y, 0 ) );

		};

		// ------------------------------------------------ 4. height-aware blend
		const col = [], nrm = [], b = [], tint = [];
		for ( let n = 0; n < 3; n ++ ) {

			col[ n ] = vec4( 0.5 ).toVar(); nrm[ n ] = vec3( 0 ).toVar(); b[ n ] = float( 0 ).toVar(); tint[ n ] = vec3( 0 ).toVar();
			If( v[ n ].greaterThan( 0.02 ), () => {

				const t = tintOf( id[ n ] );
				tint[ n ].assign( t.c );
				col[ n ].assign( vec4( 0 ) );
				sampleAt( id[ n ], t.tile, s0, sb.oneMinus(), col[ n ], nrm[ n ] );
				If( sb.greaterThan( 0 ), () => { sampleAt( id[ n ], t.tile, s0.mul( 4 ), sb, col[ n ], nrm[ n ] ); } );
				b[ n ].assign( v[ n ].add( col[ n ].a.sub( 0.5 ).mul( 0.42 ).mul( smoothstep( 0, 0.2, v[ n ] ) ) ) );

			} );

		}
		const peak = max( max( b[ 0 ], b[ 1 ] ), b[ 2 ] ).sub( 0.16 ).toVar();
		const f = b.map( ( x ) => max( x.sub( peak ), 0 ).toVar() ), sum = f[ 0 ].add( f[ 1 ] ).add( f[ 2 ] ).toVar();
		const rel = [ 0, 1, 2 ].map( ( n ) => mix( vec3( 1 ), pow( col[ n ].rgb.mul( 2 ), vec3( 2.2 ) ), u.textureStrength ).mul( tint[ n ] ).mul( f[ n ] ) );
		const albedo = rel[ 0 ].add( rel[ 1 ] ).add( rel[ 2 ] ).div( sum ).toVar();
		const cav = col[ 0 ].a.mul( f[ 0 ] ).add( col[ 1 ].a.mul( f[ 1 ] ) ).add( col[ 2 ].a.mul( f[ 2 ] ) ).div( sum ).toVar(); // photo height, for cavities
		const bump = nrm[ 0 ].mul( f[ 0 ] ).add( nrm[ 1 ].mul( f[ 1 ] ) ).add( nrm[ 2 ].mul( f[ 2 ] ) ).div( sum ).toVar();

		// ------------------------------------------------ 5. macro variation, strata, distant forest
		const rocky = saturate( w[ ROCK ].add( w[ STRATA ] ).add( w[ SCREE ] ) );
		const macro = hard.sub( 0.5 ).mul( 0.5 ).add( temp.sub( 0.5 ).mul( 0.35 ) ).add( curv.sub( 0.5 ).mul( - 0.5 ) ).mul( u.macro );
		albedo.mulAssign( macro.add( 1 ) );
		If( rocky.greaterThan( 0.05 ).and( u.strata.greaterThan( 0 ) ), () => { // beds of different rock, gently tilted

			const bed = y.add( temp.mul( 30 ) ).add( P.x.mul( 0.02 ) ).toVar();
			const band = simplex( vec2( bed.mul( 0.055 ), 3.7 ), 9 ).x.mul( 0.55 ).add( simplex( vec2( bed.mul( 0.21 ), 1.3 ), 10 ).x.mul( 0.4 ) );
			albedo.mulAssign( mix( vec3( 1 ), mix( vec3( 0.62, 0.5, 0.46 ), vec3( 1.3, 1.22, 1.12 ), band.mul( 0.5 ).add( 0.5 ) ), rocky.mul( u.strata ) ) );

		} );
		// lichen and damp streaks on temperate rock
		albedo.mulAssign( mix( vec3( 1 ), vec3( 0.88, 0.95, 0.78 ), rocky.mul( u.strata.oneMinus() ).mul( smoothstep( 0.45, 0.75, moist ) ).mul( smoothstep( 1.1, 0.7, alt ) ) ) );
		// the forest itself: past the range where trees are drawn, the ground takes the canopy's colour and roughness
		const canopy = forest.mul( smoothstep( u.treeRange.mul( 0.72 ), u.treeRange.mul( 0.98 ), dist ) ).toVar();
		If( canopy.greaterThan( 0.01 ), () => {

			// crowns: clumps of trees, then single trees while they are big enough to see
			const px = length( dPx ).add( length( dPy ) ).toVar(), one = smoothstep( 9, 3, px );
			const q = P.xz.mul( 0.13 ), n0 = simplex( q, 77 ).toVar(), n1 = simplex( vec2( P.x.mul( 0.8 ).sub( P.z.mul( 0.6 ) ), P.x.mul( 0.6 ).add( P.z.mul( 0.8 ) ) ).mul( 0.047 ), 78 ).toVar(), n2 = simplex( P.xz.mul( 0.0083 ), 79 ).x;
			const crown = n0.x.mul( one ).mul( 0.5 ).add( n1.x.mul( smoothstep( 22, 7, px ) ).mul( 0.3 ) ).add( n2.mul( 0.3 ) ).toVar();
			canopy.assign( smoothstep( 0.22, 0.5, forest.add( crown.mul( 0.22 ) ) ).mul( smoothstep( u.treeRange.mul( 0.72 ), u.treeRange.mul( 0.98 ), dist ) ) );
			albedo.assign( mix( albedo, mix( vec3( pal.forest ).mul( vec3( 1.5, 1.5, 1.7 ) ), vec3( pal.snow ).mul( 0.5 ), snow.mul( 0.55 ) ).mul( crown.mul( 0.75 ).add( 1 ) ), canopy.mul( 0.95 ) ) );
			bump.assign( mix( bump, vec3( n0.y, 0, n0.z ).mul( - 0.26 ).mul( one ), canopy ) );
			cav.assign( mix( cav, crown.mul( 0.45 ).add( 0.4 ), canopy ) );

		} );
		albedo.mulAssign( mix( float( 1 ), float( 0.72 ), forest.mul( canopy.oneMinus() ).mul( w[ GRASS ].mul( 0.5 ).oneMinus() ) ) ); // shaded needle litter

		// packed earth is paler than loose soil until it rains
		albedo.mulAssign( mix( vec3( 1 ), mix( vec3( 1.42, 1.34, 1.24 ), vec3( 0.72, 0.68, 0.64 ), u.rainWet.mul( mudOf ) ), worn.mul( snow.oneMinus() ) ) );

		// ------------------------------------------------ 6. water
		const rough = mix( float( 0.96 ), float( 0.8 ), rocky ).toVar();
		rough.assign( mix( rough, 0.62, w[ SNOW ] ) );
		const shoreWet = smoothstep( 1.5, 0.35, y.add( hard.sub( 0.5 ).mul( 1.1 ) ) ).mul( smoothstep( - 14, - 0.5, y ).mul( 0.6 ).add( 0.4 ) );
		const bedWet = smoothstep( - 0.3, - 0.04, a.w.add( u.flood.mul( FLOOD ) ).add( hard.sub( 0.5 ).mul( 0.3 ) ) ); // the river and its splash line
		const wet = saturate( max( max( shoreWet, bedWet.mul( 0.9 ) ), max( u.wetness, u.rainWet ).mul( smoothstep( 0.3, 0.75, cav.oneMinus().mul( 0.6 ).add( curv.mul( 0.5 ) ) ).mul( 0.7 ).add( 0.3 ) ) ) ).mul( snow.oneMinus() ).toVar();
		albedo.mulAssign( mix( float( 1 ), float( 0.5 ), wet ) );
		rough.assign( mix( rough, mix( float( 0.32 ), float( 0.2 ), rocky ), wet.mul( 0.85 ) ) ); // wet rock shines more than wet soil

		// puddles fill the hollows of flat ground, low spots of the texture first
		const pool = float( 0 ).toVar(), ripple = vec2( 0 ).toVar();
		If( u.puddles.greaterThan( 0.01 ).and( dist.lessThan( 260 ) ), () => {

			const low = simplex( P.xz.div( 3.7 ), 91 ).x.mul( 0.5 ).add( simplex( P.xz.div( 11 ), 92 ).x.mul( 0.5 ) ).mul( 0.3 ).add( curv.sub( 0.5 ).mul( 0.9 ) ).sub( cav.sub( 0.5 ).mul( 0.16 ) ).add( worn.mul( 0.09 ).add( rut.mul( 0.13 ) ).mul( mudOf ) ); // paths and ruts fill first
			pool.assign( smoothstep( 0, 0.05, low.sub( float( 0.3 ).sub( u.puddles.mul( 0.27 ) ) ) ).mul( smoothstep( mix( float( 0.2 ), float( 0.3 ), worn ), mix( float( 0.07 ), float( 0.14 ), worn ), slope ) ).mul( snow.oneMinus() ).mul( w[ SAND ].mul( 0.75 ).oneMinus() ).mul( smoothstep( 1.2, 2, y ) ).mul( smoothstep( 260, 160, dist ) ) );
			If( pool.greaterThan( 0.01 ).and( u.raining.greaterThan( 0.02 ) ).and( dist.lessThan( 30 ) ), () => { // rings from falling drops

				for ( const k of [ 0, 1 ] ) {

					const q = P.xz.mul( 3.1 ).add( k * 5.37 ), c = floor( q ).toVar(), h = hash21( c, float( 95 + k ) ).toVar(), t = time.mul( 1.4 ).add( h.mul( 7 ) ), age = fract( t ).toVar();
					const o = vec2( hash21( c.add( floor( t ) ), float( 97 ) ), hash21( c.sub( floor( t ) ), float( 98 ) ) ).mul( 0.5 ).add( 0.25 ), d = fract( q ).sub( o ).toVar(), r = length( d ).toVar();
					ripple.addAssign( d.div( max( r, 0.02 ) ).mul( sin( r.sub( age.mul( 0.5 ) ).mul( 42 ) ) ).mul( smoothstep( 0.12, 0, abs( r.sub( age.mul( 0.5 ) ) ) ) ).mul( age.oneMinus() ).mul( smoothstep( 0.5, 0.35, r ) ) );

				}
				ripple.mulAssign( u.raining.mul( 0.22 ).mul( smoothstep( 30, 14, dist ) ) );

			} );
			albedo.mulAssign( mix( vec3( 1 ), mix( vec3( 0.55 ), vec3( 0.8, 0.68, 0.52 ), worn ), pool ) ); // brown water on a path
			rough.assign( mix( rough, 0.04, pool ) );

		} );

		albedo.mulAssign( touch.mul( 0.4 ).oneMinus() );
		cav.mulAssign( touch.mul( 0.8 ).oneMinus() );

		outE.assign( vec3( 0 ) );
		If( y.lessThan( 0.6 ), () => {

			// silt and weed take over with depth
			const under = smoothstep( - 1.5, - 9, y );
			albedo.assign( mix( albedo, mix( vec3( 0.26, 0.25, 0.2 ), vec3( 0.13, 0.17, 0.11 ), smoothstep( 0.4, 0.65, moist ) ), under.mul( 0.75 ) ) );
			if ( water ) { // sunlight focused by the waves, as in the original ocean demo

				const cp = P.xz.mul( 0.28 );
				const c1 = mx_worley_noise_float( vec3( cp, time.mul( 0.32 ) ) ), c2 = mx_worley_noise_float( vec3( cp.mul( 1.37 ).add( 11.3 ), time.mul( 0.41 ).add( 3 ) ) );
				const sun = water.sunDirection;
				outE.assign( albedo.mul( vec3( water.sunColor ) ).mul( water.sunIntensity ).mul( pow( min( c1, c2 ).mul( 1.6 ), 5 ) ).mul( exp( min( y, 0 ).mul( 0.09 ) ) )
					.mul( smoothstep( 0.05, - 0.4, y ) ).mul( saturate( sun.y.mul( 3 ) ) ).mul( N0.y ).mul( li.x ).mul( u.caustics ).mul( 0.07 ).mul( smoothstep( 160, 60, dist ) ) );

			}

		} );

		// ------------------------------------------------ outputs
		const strength = u.normalStrength.mul( mix( float( 1 ), float( 1.35 ), rocky ) ).mul( wet.mul( 0.4 ).oneMinus() ).mul( mix( float( 1 ), float( 0.55 ), w[ SNOW ] ) );
		outN.assign( normalize( mix( N0.add( bump.mul( strength ).mul( worn.mul( 0.3 ).oneMinus() ) ).add( vec3( dish.x, 0, dish.y ).mul( snow.mul( 0.6 ).oneMinus() ) ), vec3( ripple.x, 1, ripple.y ), pool ) ) );
		outR.assign( rough );
		outAO.assign( mix( float( 1 ), li.y.mul( mix( float( 1 ), smoothstep( - 0.35, 0.6, cav ), float( 0.65 ).mul( pool.oneMinus() ) ) ).mul( pool.mul( forest ).mul( 0.6 ).oneMinus() ), u.aoStrength ) );
		outS.assign( mix( float( 1 ), li.x, u.shadowStrength ) );

		const dbg = u.debugView, c = albedo.toVar();
		If( dbg.greaterThan( 0 ), () => {

			outE.assign( vec3( 0 ) );
			const show = ( x ) => outE.assign( vec3( x ) );
			If( dbg.equal( 1 ), () => { show( outN.mul( 0.5 ).add( 0.5 ) ); } )
				.ElseIf( dbg.equal( 2 ), () => { show( vec3( saturate( slope.div( 1.5 ) ), saturate( slope.div( 1.5 ) ).oneMinus(), 0.1 ) ); } )
				.ElseIf( dbg.equal( 3 ), () => { show( curv ); } )
				.ElseIf( dbg.equal( 4 ), () => { show( vec3( li.x, li.y, 0.2 ) ); } )
				.ElseIf( dbg.equal( 5 ), () => { show( vec3( flow, aux.y.mul( 0.02 ), aux.z.mul( 0.002 ) ) ); } )
				.ElseIf( dbg.equal( 6 ), () => { // LOD: one colour per clipmap level, brighter where it is morphing

					const l = floor( lv );
					show( vec3( sin( l.mul( 1.9 ) ), sin( l.mul( 1.9 ).add( 2.1 ) ), sin( l.mul( 1.9 ).add( 4.2 ) ) ).mul( 0.35 ).add( 0.45 ).mul( N0.y.mul( 0.7 ).add( 0.3 ) ) );

				} )
				.ElseIf( dbg.equal( 7 ), () => { show( vec3( w[ GRASS ].add( w[ SAND ] ).add( w[ SNOW ] ), w[ GRASS ].add( w[ SNOW ] ).add( w[ PEBBLES ] ), w[ SNOW ].add( rocky ) ) ); } )
				.ElseIf( dbg.equal( 8 ), () => { show( vec3( canopy, w[ GRASS ], albedo.y.mul( 4 ) ) ); } );
			c.assign( vec3( 0 ) );

		} );
		return vec4( c, 1 );

	} );

	m.colorNode = surface();
	m.normalNode = normalize( cameraViewMatrix.mul( vec4( outN, 0 ) ).xyz );
	m.roughnessNode = outR;
	m.aoNode = outAO;
	m.emissiveNode = outE;
	m.receivedShadowNode = Fn( ( [ shadow ] ) => shadow.mul( outS ) );
	return m;

}

// For anything else standing on the land (trees, rocks, lighthouse): the terrain's own sun shadow at a point.
export function terrainShadow( terrain, xz = positionWorld.xz ) { return terrain.clip.sample( terrain.clip.light, xz ); }
