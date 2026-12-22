// The shape of the world: height (metres above the sea) as a function of world xz.
//
//   continents  warped low-frequency noise decides land or sea, and becomes coastal plain, beach, shelf and deep sea
//   cliffs      in patches, the coast steps up instead of sloping
//   hills       ordinary fBm, only on land
//   mountains   ridged multifractal, masked to the interior
//   terraces    flat-topped steps for mesa country
//   gullies     slope-following erosion noise (noise.js)
//   + the simulated erosion of the home region (erosion.js)
//   + fine rock detail, stronger on steep ground
//
// y = 0 is always the ocean's still-water plane.

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, uniform, abs, exp, floor, length, max, min, mix, pow, saturate, select, smoothstep } from 'three/tsl';
import { simplex, fbm, ridged, gullies } from './noise.js';

export class HeightField {

	constructor() {

		this.u = {};
		for ( const k of [ 'seed', 'continentScale', 'seaBias', 'coastSlope', 'landRise', 'seaDepth', 'cliffs', 'hillHeight', 'hillScale', 'mountainHeight', 'mountainScale',
			'ridgeSharpness', 'mountainCover', 'octaves', 'lacunarity', 'persistence', 'warp', 'terraces', 'terraceStep', 'gullies', 'roughness', 'peaks', 'streams' ] ) this.u[ k ] = uniform( 0 );
		// world → noise space. Each seed is shifted so that a good natural harbour lands on the boat's spawn point.
		this.offset = uniform( new THREE.Vector2() );
		this.simWave = uniform( 24 ); // shortest wavelength the erosion simulation sees (set by ErosionRegion)

	}

	set( shape ) { for ( const k in shape ) if ( this.u[ k ] ) this.u[ k ].value = shape[ k ]; }

	// large-scale height, before gullies. p in noise space.
	base( p, minWave ) {

		const u = this.u, S = u.seed.mul( 131 );
		// domain warp: bends coastlines and ranges so they stop looking like noise
		const w1 = vec2( simplex( p.div( 5200 ), S.add( 71 ) ).x, simplex( p.div( 5200 ), S.add( 72 ) ).x ).mul( 420 );
		const w2 = vec2( simplex( p.div( 1100 ), S.add( 73 ) ).x, simplex( p.div( 1100 ), S.add( 74 ) ).x ).mul( 38 );
		const q = p.add( w1.add( w2 ).mul( u.warp ) ).toVar();

		// c: signed "how far inland", 0 at the coast
		const c = fbm( q, u.continentScale, 6, 2.1, 0.45, minWave, S ).mul( 0.62 ).add( u.seaBias ).toVar();
		const run = c.mul( u.continentScale ).mul( u.coastSlope ).toVar(); // metres of climb if the coast kept its slope
		const plain = u.landRise.mul( float( 1 ).sub( exp( max( run, 0 ).div( u.landRise ).negate() ) ) );
		// under water: a sloping beach, then a shelf break down to the open sea
		const dn = max( run.negate(), 0 );
		const sea = float( 26 ).mul( float( 1 ).sub( exp( dn.div( - 26 ) ) ) ).add( u.seaDepth.mul( smoothstep( 0.12, 0.5, c.negate() ) ) );
		const land = smoothstep( 0, 0.16, c ).toVar();
		const h = plain.sub( sea ).toVar();

		// sea cliffs, only along some stretches
		const cliffMask = smoothstep( - 0.05, 0.35, simplex( p.div( 1700 ), S.add( 20 ) ).x );
		h.addAssign( u.cliffs.mul( cliffMask ).mul( smoothstep( 0.012, 0.03, c.add( simplex( p.div( 190 ), S.add( 21 ) ).x.mul( 0.004 ) ) ) ) );

		// hills
		h.addAssign( fbm( q, u.hillScale, min( u.octaves, 7 ), u.lacunarity, u.persistence.mul( 0.9 ), minWave, S.add( 30 ) ).mul( 0.55 ).add( 0.35 ).mul( u.hillHeight ).mul( land ) );

		// mountains
		const cover = simplex( p.div( 7800 ), S.add( 40 ) ).x.mul( 0.5 ).add( u.mountainCover );
		const inland = smoothstep( 0.03, 0.34, c ).mul( saturate( cover ) ).toVar();
		const r = ridged( q, u.mountainScale, u.octaves, u.lacunarity, u.persistence.add( 0.02 ), minWave, S.add( 50 ) ).toVar();
		const m = pow( saturate( r.mul( 1.18 ) ), u.ridgeSharpness ).mul( inland ).toVar();
		h.addAssign( m.mul( u.mountainHeight ) );

		return h;

	}

	// Mesas: quantise the height into benches with steep risers. Applied after erosion, so canyons are cut through the beds.
	// The step height drifts across the map so benches are not level everywhere. Returns ( height, slope multiplier ).
	terrace( p, h ) {

		const u = this.u, st = u.terraceStep, S = u.seed.mul( 131 );
		const k = h.add( simplex( p.div( 900 ), S.add( 60 ) ).x.mul( 14 ) ).add( simplex( p.div( 130 ), S.add( 61 ) ).x.mul( 5 ) ).div( st ).toVar(), fk = k.sub( floor( k ) ).toVar();
		const riser = smoothstep( 0.6, 0.94, fk );
		const change = riser.mul( 0.8 ).add( fk.mul( 0.2 ) ).sub( fk ).mul( st ); // zero at each bench edge, so nothing accumulates
		const amount = u.terraces.mul( smoothstep( 12, 45, h ) ).toVar();
		const x = saturate( fk.sub( 0.6 ).div( 0.34 ) );
		const steep = x.mul( x.oneMinus() ).mul( 6 / 0.34 * 0.8 ).add( 0.2 );
		return vec2( h.add( change.mul( amount ) ), mix( float( 1 ), steep, amount ) );

	}

	// Height with gullies, and its gradient: ( h, ∂h/∂x, ∂h/∂z ). `eroded` is the simulated change
	// ( Δh, its gradient, how much of the simulation applies here 0..1 ): the gullies follow the eroded slopes, and inside
	// the simulated region only the small ones are added, since the big valleys are already there.
	coarse( world, minWave, eroded = vec4( 0 ), still = float( 0 ) ) { // `still` 0..1: no gullies here (river channels)

		const p = world.add( this.offset ).toVar();
		const e = max( float( minWave ).mul( 0.5 ), 6 ).toVar();
		// the simulation cannot see features near its own cell size, so inside the region the base leaves them out too
		// (otherwise they would survive as pits and bumps the rivers never got to erode)
		const mw = mix( float( minWave ), max( float( minWave ), this.simWave ), eroded.w ).toVar();
		const h = this.base( p, mw ).toVar();
		const g = vec2( this.base( p.add( vec2( e, 0 ) ), mw ).sub( h ), this.base( p.add( vec2( 0, e ) ), mw ).sub( h ) ).div( e ).add( eroded.yz ).toVar();
		h.addAssign( eroded.x );
		const te = this.terrace( p, h ).toVar();
		h.assign( te.x );
		g.mulAssign( te.y );
		const calm = smoothstep( 1, 25, h ).add( smoothstep( - 4, - 40, h ).mul( 0.35 ) ).mul( still.oneMinus() ); // beaches stay smooth
		const gu = gullies( p, g, float( 420 ), float( 9 ), this.u.gullies.mul( calm ), eroded.w, float( minWave ), this.u.seed.mul( 131 ).add( 300 ) ).toVar();
		return vec3( h.add( gu.x ), gu.yz );

	}

	// centimetre-to-metre relief. `slope` is rise over run of everything above.
	detail( world, h, slope, smooth, minWave ) {

		const p = world.add( this.offset ), S = this.u.seed.mul( 131 );
		const rocky = smoothstep( 0.4, 1.1, slope ).mul( smooth.oneMinus() ).toVar();
		const crag = ridged( p, float( 26 ), float( 7 ), float( 2.1 ), float( 0.36 ), float( minWave ), S.add( 400 ) ).sub( 0.42 ).mul( 4.6 ).mul( rocky );
		const soil = fbm( p, float( 9 ), float( 5 ), float( 2.1 ), float( 0.45 ), float( minWave ), S.add( 420 ) ).mul( 0.13 );
		const nearSea = smoothstep( 0.6, 5, abs( h.sub( 0.5 ) ) ); // keep beaches clean so the shoreline reads as sand, not lumps
		return crag.add( soil ).mul( this.u.roughness ).mul( nearSea );

	}

}
