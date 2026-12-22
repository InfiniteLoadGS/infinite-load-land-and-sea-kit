// Noise building blocks, all TSL. Everything is a pure function of (position, seed), so any tile of the
// world can be evaluated at any time, in any order and at any resolution, and always gives the same answer.
// That property is what makes endless streaming possible.
//
// Every octave loop takes `minWave`, the shortest wavelength (metres) the caller can represent. Octaves near
// that limit fade to their average, so a coarse LOD is a properly filtered version of a fine one instead of
// an aliased one, and geomorphing between them has little left to hide.

import { Fn, If, Loop, Break, float, int, uint, vec2, vec3, uvec2, floor, step, dot, max, min, abs, sin, cos, exp, sqrt, length,
	smoothstep, saturate, mix } from 'three/tsl';

const TAU = Math.PI * 2;

// Integer hash (no sin(), so every GPU makes the same world). Returns 0..1.
export const hash21 = Fn( ( [ cell, seed ] ) => {

	const h = uint( int( cell.x ) ).mul( uint( 1597334677 ) ).bitXor( uint( int( cell.y ) ).mul( uint( 3812015801 ) ) )
		.bitXor( uint( seed ).mul( uint( 2246822519 ) ) ).toVar();
	h.assign( h.bitXor( h.shiftRight( uint( 15 ) ) ).mul( uint( 2869860233 ) ) );
	h.assign( h.bitXor( h.shiftRight( uint( 13 ) ) ).mul( uint( 3266489909 ) ) );
	h.assign( h.bitXor( h.shiftRight( uint( 16 ) ) ) );
	return float( h.shiftRight( uint( 8 ) ) ).div( 16777216 );

} ).setLayout( { name: 'tHash21', type: 'float', inputs: [ { name: 'cell', type: 'vec2' }, { name: 'seed', type: 'float' } ] } );

// 2D simplex noise with analytic derivatives: returns ( n, ∂n/∂x, ∂n/∂y ), n in about -1..1.
export const simplex = Fn( ( [ p, seed ] ) => {

	const F = 0.36602540378, G = 0.2113248654;
	const i = floor( p.add( p.x.add( p.y ).mul( F ) ) ).toVar();
	const a = p.sub( i ).add( i.x.add( i.y ).mul( G ) ).toVar();
	const m = step( a.y, a.x );
	const o = vec2( m, m.oneMinus() ).toVar();
	const b = a.sub( o ).add( G ).toVar();
	const c = a.sub( 1 ).add( 2 * G ).toVar();
	const w = max( vec3( 0.5 ).sub( vec3( dot( a, a ), dot( b, b ), dot( c, c ) ) ), 0 ).toVar();
	const ang = vec3( hash21( i, seed ), hash21( i.add( o ), seed ), hash21( i.add( 1 ), seed ) ).mul( TAU ).toVar();
	const cs = cos( ang ).toVar(), sn = sin( ang ).toVar();
	const ga = vec2( cs.x, sn.x ), gb = vec2( cs.y, sn.y ), gc = vec2( cs.z, sn.z );
	const d = vec3( dot( ga, a ), dot( gb, b ), dot( gc, c ) ).toVar();
	const w2 = w.mul( w ).toVar(), w4 = w2.mul( w2 ).toVar();
	const k = w2.mul( w ).mul( d ).mul( - 8 ).toVar();
	const n = dot( w4, d );
	const g = a.mul( k.x ).add( b.mul( k.y ) ).add( c.mul( k.z ) ).add( ga.mul( w4.x ) ).add( gb.mul( w4.y ) ).add( gc.mul( w4.z ) );
	return vec3( n, g ).mul( 99.2 );

} ).setLayout( { name: 'tSimplex', type: 'vec3', inputs: [ { name: 'p', type: 'vec2' }, { name: 'seed', type: 'float' } ] } );

const octaveFade = ( wave, minWave ) => smoothstep( minWave, minWave.mul( 2 ), wave );

// Fractal Brownian motion. `p` in metres, `wave` the longest wavelength.
export const fbm = Fn( ( [ p, wave, octaves, lacunarity, gain, minWave, seed ] ) => {

	const sum = float( 0 ).toVar(), amp = float( 1 ).toVar(), w = float( wave ).toVar(), s = float( seed ).toVar();
	const q = vec2( p ).toVar();
	Loop( { start: int( 0 ), end: int( octaves ), type: 'int', condition: '<' }, () => {

		If( w.lessThan( minWave ), () => { Break(); } );
		sum.addAssign( simplex( q.div( w ), s ).x.mul( amp ).mul( octaveFade( w, minWave ) ) );
		amp.mulAssign( gain );
		w.divAssign( lacunarity );
		q.assign( vec2( q.x.mul( 0.8 ).sub( q.y.mul( 0.6 ) ), q.x.mul( 0.6 ).add( q.y.mul( 0.8 ) ) ) ); // rotate, so octaves never line up
		s.addAssign( 1 );

	} );
	return sum;

} ).setLayout( { name: 'tFbm', type: 'float', inputs: [ { name: 'p', type: 'vec2' }, { name: 'wave', type: 'float' }, { name: 'octaves', type: 'float' },
	{ name: 'lacunarity', type: 'float' }, { name: 'gain', type: 'float' }, { name: 'minWave', type: 'float' }, { name: 'seed', type: 'float' } ] } );

// Ridged multifractal (after Musgrave): sharp crests where the noise crosses zero, and each octave is weighted
// by the one before it, so ridges get rough while valley floors stay smooth. About 0..1.
export const ridged = Fn( ( [ p, wave, octaves, lacunarity, gain, minWave, seed ] ) => {

	const sum = float( 0 ).toVar(), amp = float( 1 ).toVar(), norm = float( 0 ).toVar(), prev = float( 1 ).toVar();
	const w = float( wave ).toVar(), s = float( seed ).toVar(), q = vec2( p ).toVar();
	Loop( { start: int( 0 ), end: int( octaves ), type: 'int', condition: '<' }, () => {

		const f = octaveFade( w, minWave ).toVar();
		const n = float( 0.42 ).toVar(); // the average of the sharpened ridge, used once an octave has faded
		If( f.greaterThan( 0 ), () => {

			const r = float( 1 ).sub( abs( simplex( q.div( w ), s ).x ) ).toVar();
			n.assign( mix( n, r.mul( r ), f ) );

		} );
		sum.addAssign( n.mul( amp ).mul( prev ) );
		norm.addAssign( amp );
		prev.assign( saturate( n.mul( prev ).mul( 1.9 ) ) );
		amp.mulAssign( gain );
		w.divAssign( lacunarity );
		q.assign( vec2( q.x.mul( 0.8 ).sub( q.y.mul( 0.6 ) ), q.x.mul( 0.6 ).add( q.y.mul( 0.8 ) ) ) );
		s.addAssign( 1 );

	} );
	return sum.div( norm );

} ).setLayout( { name: 'tRidged', type: 'float', inputs: [ { name: 'p', type: 'vec2' }, { name: 'wave', type: 'float' }, { name: 'octaves', type: 'float' },
	{ name: 'lacunarity', type: 'float' }, { name: 'gain', type: 'float' }, { name: 'minWave', type: 'float' }, { name: 'seed', type: 'float' } ] } );

// Stripes that run along `dir`: a sum of randomly placed windowed waves whose crests all follow one direction.
// Returns ( cos, sin ) of the blended phase, renormalised so the stripes keep their contrast where cells meet.
const stripes = Fn( ( [ p, side, seed ] ) => {

	const cell = floor( p ).toVar(), f = p.sub( cell ).toVar();
	const acc = vec2( 0 ).toVar(), tot = float( 1e-4 ).toVar();
	Loop( { start: int( - 1 ), end: int( 1 ), type: 'int', condition: '<=', name: 'ox' }, ( { ox } ) => {

		Loop( { start: int( - 1 ), end: int( 1 ), type: 'int', condition: '<=', name: 'oy' }, ( { oy } ) => {

			const o = vec2( float( ox ), float( oy ) ).toVar(), c = cell.add( o ).toVar();
			const pivot = vec2( hash21( c, seed ), hash21( c, seed.add( 57 ) ) ).mul( 0.7 ).add( 0.15 );
			const v = f.sub( o ).sub( pivot ).toVar();
			const w = max( exp( dot( v, v ).mul( - 2.2 ) ).sub( 0.02 ), 0 ).toVar();
			const ph = dot( v, side ).mul( TAU ).toVar();
			acc.addAssign( vec2( cos( ph ), sin( ph ) ).mul( w ) );
			tot.addAssign( w );

		} );

	} );
	acc.divAssign( tot );
	return acc.div( max( length( acc ), 0.35 ) );

} ).setLayout( { name: 'tStripes', type: 'vec2', inputs: [ { name: 'p', type: 'vec2' }, { name: 'side', type: 'vec2' }, { name: 'seed', type: 'float' } ] } );

// Stateless erosion: carves branching gullies that follow the slope, without simulating anything.
//
// Each octave lays down stripes that run straight downhill, then adds the slope of those stripes to the running
// gradient, so the next, finer octave branches off the sides of the bigger gullies. The idea comes from the
// slope-aligned "erosion noise" family (Clay John 2020, and later work by Rune Skovbo Johansen); this is an
// independent TSL version. Because it needs only the local slope, it works anywhere in an endless world.
//
//   in:  p (m), g = height gradient, wave (m), strength, minWave (m), seed
//   out: ( height offset, new gradient x, new gradient z ), and gully depth is ~0 on flat ground
export const gullies = Fn( ( [ p, g0, wave, octaves, strength, simulated, minWave, seed ] ) => {

	const g = vec2( g0 ).toVar(), h = float( 0 ).toVar(), w = float( wave ).toVar(), s = float( seed ).toVar();
	Loop( { start: int( 0 ), end: int( octaves ), type: 'int', condition: '<' }, () => {

		If( w.lessThan( minWave.mul( 1.2 ) ), () => { Break(); } );
		const sl = length( g ).add( 1e-5 ).toVar();
		const side = vec2( g.y.negate(), g.x ).div( sl ).toVar();
		const cs = stripes( p.div( w ), side, s ).toVar();
		// deeper on steeper ground, but never steeper than the slope it cuts into
		const amp = w.mul( 0.085 ).mul( strength ).mul( smoothstep( 0.04, 0.7, sl ) ).mul( octaveFade( w, minWave.mul( 1.2 ) ) )
			.mul( mix( float( 1 ), smoothstep( 110, 40, w ).mul( 0.85 ), simulated ) ).toVar();
		h.addAssign( cs.x.sub( 0.35 ).mul( amp ) );
		g.addAssign( side.mul( cs.y.mul( amp ).mul( - TAU ).div( w ) ) );
		w.divAssign( 1.9 );
		s.addAssign( 3 );

	} );
	return vec3( h, g );

} ).setLayout( { name: 'tGullies', type: 'vec3', inputs: [ { name: 'p', type: 'vec2' }, { name: 'g0', type: 'vec2' }, { name: 'wave', type: 'float' }, { name: 'octaves', type: 'float' },
	{ name: 'strength', type: 'float' }, { name: 'simulated', type: 'float' }, { name: 'minWave', type: 'float' }, { name: 'seed', type: 'float' } ] } );
