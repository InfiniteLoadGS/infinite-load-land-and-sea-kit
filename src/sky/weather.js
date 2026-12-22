// Weather: one state that everything else follows.
//
//   preset  ──►  target  ──eases──►  now  ──►  clouds, haze, mist, wind, rain, snow, lightning     (what the sky does)
//                                     │
//                                     └──►  wetness, puddles, flood, snow                          (what the ground remembers)
//
// The second row is the important one. Rain that only falls looks like an overlay; rain that leaves the soil dark, the rock shiny,
// the hollows full and the rivers high looks like weather. Those values build up while it rains or snows and fade afterwards,
// at rates that depend on the sun, so the land dries out from a storm instead of switching back.
//
// To use it with your own ground shader, read `weather.ground` (TSL uniforms, all 0..1):
//   wetness   darken porous surfaces, lower the roughness of everything
//   puddles   how full the hollows are
//   flood     how high rivers stand above normal
//   snow      snow lying on flat ground. Compare it with slope and noise, see snowCover() in terrain/material.js
//   rain      how hard it is raining right now, for ripples
// and `weather.now.wind` (m/s) or `weather.onChange` for anything on the CPU: waves, trees, sound.

import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';

//                    cover   type  density base  thick  wisps  dark  haze  mist  wind  rain  snow  bolts cold
const row = ( ...v ) => Object.fromEntries( [ 'coverage', 'type', 'density', 'base', 'thickness', 'wisps', 'dark', 'haze', 'mist', 'wind', 'rain', 'snow', 'lightning', 'cold' ].map( ( k, i ) => [ k, v[ i ] ] ) );
export const WEATHER = {
	'Clear':         row( 0.10, 0.60, 0.90, 1500, 900,  0.35, 0,    0.8,  0.25, 5,  0,    0,    0,    0 ),
	'Partly cloudy': row( 0.42, 0.85, 1.00, 1350, 1500, 0.45, 0,    1.0,  0.35, 7,  0,    0,    0,    0 ),
	'Overcast':      row( 0.76, 0.35, 0.90, 1150, 1300, 0.30, 0.35, 1.7,  0.45, 8,  0,    0,    0,    0 ),
	'Rain':          row( 0.84, 0.45, 1.10, 950,  1700, 0,    0.65, 3.2,  0.55, 11, 0.6,  0,    0,    0 ),
	'Stormy':        row( 0.86, 0.95, 1.35, 850,  2900, 0,    1,    4.2,  0.4,  19, 1,    0,    1,    0 ),
	'Snow':          row( 0.80, 0.35, 0.85, 900,  1200, 0,    0.2,  4.0,  0.45, 6,  0,    0.8,  0,    1 ),
};
// what the storm slider passes through, 0 to 1
const STORM = [ 'Clear', 'Partly cloudy', 'Overcast', 'Rain', 'Stormy' ];
const approach = ( a, b, seconds, dt ) => a + ( b - a ) * ( 1 - Math.exp( - dt / Math.max( seconds, 1e-3 ) ) );
const toward = ( a, b, step ) => a < b ? Math.min( a + step, b ) : Math.max( a - step, b );

export class Weather {

	constructor( name = 'Partly cloudy' ) {

		this.preset = name;
		this.storm = 0.25;
		this.target = { ...WEATHER[ name ] };
		this.now = { ...WEATHER[ name ] };
		this.change = 9; // seconds for most of a change of weather
		this.speed = 1; // how fast the ground gets wet, snowy and dry again
		this.ground = { wetness: uniform( 0 ), puddles: uniform( 0 ), flood: uniform( 0 ), snow: uniform( 0 ), rain: uniform( 0 ) };
		this.auto = false; this._timer = 40;
		this.onChange = []; // called with ( now ) every frame while something moves

	}

	set( name, instant = false ) {

		this.preset = name; Object.assign( this.target, WEATHER[ name ] );
		const i = STORM.indexOf( name ); if ( i >= 0 ) this.storm = i / ( STORM.length - 1 );
		if ( instant ) this.settle();

	}

	/** One number for everything: 0 = clear, 1 = thunderstorm. Drives clouds, light, haze, wind, waves, trees, rain and rivers. */
	setStorm( s ) {

		this.storm = THREE.MathUtils.clamp( s, 0, 1 );
		const x = this.storm * ( STORM.length - 1 ), i = Math.min( Math.floor( x ), STORM.length - 2 ), a = WEATHER[ STORM[ i ] ], b = WEATHER[ STORM[ i + 1 ] ];
		for ( const k in a ) this.target[ k ] = THREE.MathUtils.lerp( a[ k ], b[ k ], x - i );
		this.preset = STORM[ Math.round( x ) ];

	}

	/** Jump to the end of the change, with the ground as it would be after a while of it. */
	settle() {

		const n = Object.assign( this.now, this.target ), g = this.ground;
		g.rain.value = n.rain; g.wetness.value = n.rain > 0.05 ? 1 : 0; g.puddles.value = Math.min( 1, n.rain * 1.1 ); g.flood.value = n.rain * 0.9; g.snow.value = n.snow > 0.05 ? 0.85 : 0;

	}

	update( dt, sunHeight = 0.5 ) {

		const n = this.now, t = this.target, g = this.ground, warm = THREE.MathUtils.clamp( sunHeight * 1.6 + 0.25, 0.1, 1 ) * ( 1 - n.coverage * 0.6 );
		if ( this.auto && ( this._timer -= dt ) < 0 ) { // wander between kinds of weather

			this._timer = 50 + Math.random() * 90;
			this.setStorm( Math.max( 0, Math.min( 1, this.storm + ( Math.random() - 0.52 ) * 0.7 ) ) );

		}
		for ( const k in t ) n[ k ] = approach( n[ k ], t[ k ], this.change * ( k === 'rain' || k === 'snow' || k === 'lightning' ? 0.6 : 0.4 ), dt );
		// clouds gather before the rain falls
		const wet = n.rain * THREE.MathUtils.smoothstep( n.coverage, 0.6, 0.84 ), white = n.snow * THREE.MathUtils.smoothstep( n.coverage, 0.55, 0.8 );
		this.falling = { rain: wet, snow: white };
		const s = dt * this.speed;
		g.rain.value = wet;
		g.wetness.value = wet > 0.03 ? toward( g.wetness.value, Math.min( 1, 0.45 + wet ), s * wet / 14 ) : toward( g.wetness.value, g.snow.value > 0.05 && n.cold < 0.5 ? 0.6 : 0, s * warm / 55 ); // melting snow keeps the ground wet
		g.puddles.value = wet > 0.15 ? toward( g.puddles.value, wet, s * wet / 38 ) : toward( g.puddles.value, 0, s * warm / 110 );
		g.flood.value = toward( g.flood.value, Math.min( 1, wet * 1.05 + ( n.cold < 0.5 && g.snow.value > 0.1 ? 0.25 : 0 ) ), s / ( wet > g.flood.value ? 45 : 120 ) );
		const melt = n.cold > 0.5 ? 0 : warm / 45 + wet / 22;
		g.snow.value = white > 0.03 ? toward( g.snow.value, 1, s * white / 50 ) : toward( g.snow.value, 0, s * melt );
		for ( const f of this.onChange ) f( n );

	}

}
