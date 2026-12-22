// Ocean wave spectrum: JONSWAP (with a Phillips fallback), directional spreading,
// dispersion, and the GPU pass that builds the initial spectrum h0(k) for every cascade.
//
// Units: metres, seconds, radians. k is the wavenumber vector (rad/m), ω the angular frequency (rad/s).
//
// The directional wave spectrum S(kx, kz) is built from three pieces:
//   1. an omnidirectional frequency spectrum S(ω)          (JONSWAP, Hasselmann et al. 1973)
//   2. the dispersion relation ω(k) and its derivative      (deep water: ω² = g k, plus surface tension)
//   3. a directional spreading function D(ω, θ)             (Donelan-Banner 1985, or cos-2s / Mitsuyasu)
// Changing variables from (ω, θ) to (kx, kz) uses dkx dkz = k dk dθ, so
//   S(kx, kz) = S(ω) · (dω/dk) / k · D(ω, θ).
//
// Each Fourier amplitude is a complex Gaussian with variance S·Δk²/2 (Tessendorf 2001, eq. 42),
// so the variance of the height field equals ∫S dk, which makes the wave heights physical.

import { Fn, float, int, vec2, vec4, uniform, uniformArray, instancedArray, instanceIndex,
	sqrt, exp, pow, abs, atan, cos, cosh, tanh, select, max, If, log, sin } from 'three/tsl';

export const GRAVITY = 9.81;
const SURFACE_TENSION = 0.074 / 1000; // σ/ρ for sea water, m³/s²

// ---------------------------------------------------------------- CPU-side maths
// Used for wind-derived parameters, the significant wave height readout and the tests.

export function jonswapParams( windSpeed, fetchKm ) {

	const U = Math.max( windSpeed, 0.1 );
	const F = Math.max( fetchKm, 0.1 ) * 1000;
	// Hasselmann et al. (1973): fetch-limited JONSWAP fit
	const alpha = 0.076 * Math.pow( U * U / ( F * GRAVITY ), 0.22 );
	const peakOmega = 22 * Math.pow( GRAVITY * GRAVITY / ( U * F ), 1 / 3 );
	// a fully developed sea cannot peak above the Pierson-Moskowitz frequency 0.877 g/U
	return { alpha, peakOmega: Math.max( peakOmega, 0.877 * GRAVITY / U ) };

}

// cos-2s normalisation so that ∫ D dθ = 1 over [-π, π]:  Q(s) = 2^(2s-1)/π · Γ(s+1)² / Γ(2s+1)
export function cos2sNorm( s ) {

	const lgamma = ( x ) => { // Lanczos approximation of ln Γ(x)

		const c = [ 76.18009172947146, - 86.50532032941677, 24.01409824083091, - 1.231739572450155, 0.1208650973866179e-2, - 0.5395239384953e-5 ];
		let y = x, tmp = x + 5.5;
		tmp -= ( x + 0.5 ) * Math.log( tmp );
		let ser = 1.000000000190015;
		for ( let j = 0; j < 6; j ++ ) ser += c[ j ] / ++ y;
		return - tmp + Math.log( 2.5066282746310005 * ser / x );

	};
	return Math.exp( ( 2 * s - 1 ) * Math.LN2 - Math.log( Math.PI ) + 2 * lgamma( s + 1 ) - lgamma( 2 * s + 1 ) );

}

export function dispersionCPU( k, capillary ) {

	const w = Math.sqrt( GRAVITY * k + ( capillary ? SURFACE_TENSION * k * k * k : 0 ) );
	const dwdk = ( GRAVITY + ( capillary ? 3 * SURFACE_TENSION * k * k : 0 ) ) / ( 2 * Math.max( w, 1e-6 ) );
	return { w, dwdk };

}

function spreadingCPU( p, w, wp, theta ) {

	if ( p.spreading === 0 ) { // Donelan-Banner

		const r = w / wp;
		const beta = r < 0.95 ? 2.61 * Math.pow( r, 1.3 ) : r < 1.6 ? 2.28 * Math.pow( r, - 1.3 ) : Math.pow( 10, - 0.4 + 0.8393 * Math.exp( - 0.567 * Math.log( r * r ) ) );
		const sech = 1 / Math.cosh( beta * theta );
		return beta / ( 2 * Math.tanh( beta * Math.PI ) ) * sech * sech;

	}
	return cos2sNorm( p.spreadS ) * Math.pow( Math.abs( Math.cos( theta / 2 ) ), 2 * p.spreadS );

}

// Directional spectrum S(kx, kz) in m⁴ (so that S·Δk² is a variance in m²).
export function spectrumCPU( p, kx, kz ) {

	const k = Math.hypot( kx, kz );
	if ( k < 1e-6 ) return 0;
	const { alpha, peakOmega } = jonswapParams( p.windSpeed, p.fetch );
	const { w, dwdk } = dispersionCPU( k, p.capillary );
	let F; // omnidirectional spectrum in k
	if ( p.type === 0 ) {

		const sigma = w <= peakOmega ? 0.07 : 0.09;
		const r = Math.exp( - ( ( w - peakOmega ) ** 2 ) / ( 2 * sigma * sigma * peakOmega * peakOmega ) );
		const Sw = alpha * GRAVITY * GRAVITY / Math.pow( w, 5 ) * Math.exp( - 1.25 * Math.pow( peakOmega / w, 4 ) ) * Math.pow( p.gamma, r );
		F = Sw * dwdk;

	} else {

		const L = p.windSpeed * p.windSpeed / GRAVITY;
		F = 0.5 * 0.0081 * Math.pow( k, - 3 ) * Math.exp( - 1 / ( k * L * k * L ) );

	}
	const theta = Math.atan2( kz * Math.cos( p.windAngle ) - kx * Math.sin( p.windAngle ), kx * Math.cos( p.windAngle ) + kz * Math.sin( p.windAngle ) );
	const D = spreadingCPU( p, w, p.type === 0 ? peakOmega : 0.877 * GRAVITY / p.windSpeed, theta );
	return F / k * D * Math.exp( - k * k * p.shortWave * p.shortWave );

}

// Height variance carried by one cascade's band, summed exactly over the same grid the GPU uses.
export function cascadeVarianceCPU( p, L, N, kMin, kMax ) {

	const dk = 2 * Math.PI / L;
	let v = 0;
	for ( let m = 1; m < N; m ++ ) for ( let n = 1; n < N; n ++ ) {

		const kx = ( n - N / 2 ) * dk, kz = ( m - N / 2 ) * dk;
		const k = Math.hypot( kx, kz );
		if ( k < kMin || k >= kMax ) continue;
		v += spectrumCPU( p, kx, kz ) * dk * dk;

	}
	return v;

}

// ---------------------------------------------------------------- GPU

// Seeded Gaussian random numbers (Box-Muller on a small PRNG), one complex number per texel.
function gaussianNoise( count, seed = 1337 ) {

	let s = seed >>> 0;
	const rand = () => { // mulberry32

		s = ( s + 0x6D2B79F5 ) >>> 0;
		let t = s;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};
	const out = new Float32Array( count * 2 );
	for ( let i = 0; i < count; i ++ ) {

		const u1 = Math.max( rand(), 1e-9 ), u2 = rand();
		const r = Math.sqrt( - 2 * Math.log( u1 ) );
		out[ i * 2 ] = r * Math.cos( 2 * Math.PI * u2 );
		out[ i * 2 + 1 ] = r * Math.sin( 2 * Math.PI * u2 );

	}
	return out;

}

// Uniforms shared by the spectrum and time-evolution passes.
export function createSpectrumUniforms( params ) {

	return {
		windSpeed: uniform( params.windSpeed ),
		windDir: uniform( params.windAngle ), // radians, direction the wind blows towards
		alpha: uniform( 0.01 ),
		peakOmega: uniform( 1 ),
		gamma: uniform( params.gamma ),
		type: uniform( params.type ), // 0 JONSWAP, 1 Phillips
		spreading: uniform( params.spreading ), // 0 Donelan-Banner, 1 cos-2s
		spreadS: uniform( params.spreadS ),
		spreadNorm: uniform( cos2sNorm( params.spreadS ) ),
		capillary: uniform( params.capillary ? 1 : 0 ),
		shortWave: uniform( params.shortWave ),
	};

}

export function updateSpectrumUniforms( u, params ) {

	const { alpha, peakOmega } = jonswapParams( params.windSpeed, params.fetch );
	u.windSpeed.value = params.windSpeed;
	u.windDir.value = params.windAngle;
	u.alpha.value = alpha;
	u.peakOmega.value = params.type === 0 ? peakOmega : 0.877 * GRAVITY / params.windSpeed;
	u.gamma.value = params.gamma;
	u.type.value = params.type;
	u.spreading.value = params.spreading;
	u.spreadS.value = params.spreadS;
	u.spreadNorm.value = cos2sNorm( params.spreadS );
	u.capillary.value = params.capillary ? 1 : 0;
	u.shortWave.value = params.shortWave;

}

// ω(k) and dω/dk as TSL nodes. Deep water: ω² = g k; with capillary on: ω² = g k + (σ/ρ) k³.
export function dispersionNode( k, capillary ) {

	const w = sqrt( k.mul( GRAVITY ).add( capillary.mul( SURFACE_TENSION ).mul( k.mul( k ).mul( k ) ) ) );
	const dwdk = float( GRAVITY ).add( capillary.mul( 3 * SURFACE_TENSION ).mul( k.mul( k ) ) ).div( max( w.mul( 2 ), 1e-6 ) );
	return { w, dwdk };

}

// S(kx, kz) as a TSL node expression (mirrors spectrumCPU).
function spectrumNode( u, kx, kz ) {

	const k = max( sqrt( kx.mul( kx ).add( kz.mul( kz ) ) ), 1e-6 );
	const { w, dwdk } = dispersionNode( k, u.capillary );
	const wp = u.peakOmega;

	// JONSWAP: S(ω) = α g² ω⁻⁵ exp(-5/4 (ωp/ω)⁴) γ^r,  r = exp(-(ω-ωp)² / (2 σ² ωp²))
	const sigma = select( w.lessThanEqual( wp ), float( 0.07 ), float( 0.09 ) );
	const r = exp( w.sub( wp ).mul( w.sub( wp ) ).negate().div( sigma.mul( sigma ).mul( wp ).mul( wp ).mul( 2 ) ) );
	const Sw = u.alpha.mul( GRAVITY * GRAVITY ).div( pow( w, 5 ) ).mul( exp( pow( wp.div( w ), 4 ).mul( - 1.25 ) ) ).mul( pow( u.gamma, r ) );
	const Fj = Sw.mul( dwdk );

	// Phillips (Tessendorf's fallback): F(k) = α/2 k⁻³ exp(-1/(kL)²), L = U²/g
	const Lw = u.windSpeed.mul( u.windSpeed ).div( GRAVITY );
	const kL = k.mul( Lw );
	const Fp = float( 0.5 * 0.0081 ).div( k.mul( k ).mul( k ) ).mul( exp( float( - 1 ).div( kL.mul( kL ) ) ) );

	const F = select( u.type.equal( 0 ), Fj, Fp );

	// angle between k and the wind
	const cw = cos( u.windDir ), sw = sin( u.windDir );
	const theta = atan( kz.mul( cw ).sub( kx.mul( sw ) ), kx.mul( cw ).add( kz.mul( sw ) ) );

	// Donelan-Banner (1985) sech² spreading, β depends on ω/ωp
	const ratio = w.div( wp );
	const betaA = pow( ratio, 1.3 ).mul( 2.61 );
	const betaB = pow( ratio, - 1.3 ).mul( 2.28 );
	const betaC = pow( float( 10 ), exp( log( ratio.mul( ratio ) ).mul( - 0.567 ) ).mul( 0.8393 ).sub( 0.4 ) );
	const beta = select( ratio.lessThan( 0.95 ), betaA, select( ratio.lessThan( 1.6 ), betaB, betaC ) );
	const sech = float( 1 ).div( cosh( beta.mul( theta ) ) );
	const Ddb = beta.div( tanh( beta.mul( Math.PI ) ).mul( 2 ) ).mul( sech ).mul( sech );

	// cos-2s (Mitsuyasu-style), normalised on the CPU
	const Dcos = u.spreadNorm.mul( pow( abs( cos( theta.mul( 0.5 ) ) ), u.spreadS.mul( 2 ) ) );

	const D = select( u.spreading.equal( 0 ), Ddb, Dcos );
	return F.div( k ).mul( D ).mul( exp( k.mul( k ).mul( u.shortWave ).mul( u.shortWave ).negate() ) );

}

// Builds the buffers and the compute pass that fills h0 for every cascade.
//   h0[i] = vec4( h0(k), conj(h0(-k)) )  — both halves are needed for Hermitian time evolution.
export function createInitialSpectrum( N, cascades, u, seed ) {

	const C = cascades.length;
	const NN = N * N;
	const noise = instancedArray( gaussianNoise( C * NN, seed ), 'vec2' );
	const h0 = instancedArray( C * NN, 'vec4' );
	const lengths = uniformArray( cascades.map( ( c ) => c.L ), 'float' );
	const kMin = uniformArray( cascades.map( ( c ) => c.kMin ), 'float' );
	const kMax = uniformArray( cascades.map( ( c ) => c.kMax ), 'float' );

	const kernel = Fn( () => {

		const idx = int( instanceIndex );
		const c = idx.div( NN );
		const local = idx.mod( NN );
		const n = local.mod( N ), m = local.div( N );
		const L = lengths.element( c );
		const dk = float( 2 * Math.PI ).div( L );
		const kx = float( n.sub( N / 2 ) ).mul( dk );
		const kz = float( m.sub( N / 2 ) ).mul( dk );
		const k = sqrt( kx.mul( kx ).add( kz.mul( kz ) ) );

		// index of -k on the same grid
		const nNeg = int( N ).sub( n ).mod( N ), mNeg = int( N ).sub( m ).mod( N );
		const g1 = noise.element( idx );
		const g2 = noise.element( c.mul( NN ).add( mNeg.mul( N ) ).add( nNeg ) );

		// amplitude: E|h0|² = S Δk² / 2  →  h0 = ξ · sqrt(S Δk² / 4) with ξ a unit complex Gaussian pair
		const a1 = sqrt( max( spectrumNode( u, kx, kz ), 0 ).mul( dk ).mul( dk ).mul( 0.25 ) );
		const a2 = sqrt( max( spectrumNode( u, kx.negate(), kz.negate() ), 0 ).mul( dk ).mul( dk ).mul( 0.25 ) );
		const hk = g1.mul( a1 );
		const hmk = g2.mul( a2 );

		// keep each wavelength in exactly one cascade; drop the Nyquist row/column (no -k partner)
		const inBand = k.greaterThanEqual( kMin.element( c ) ).and( k.lessThan( kMax.element( c ) ) )
			.and( n.notEqual( 0 ) ).and( m.notEqual( 0 ) );
		const value = vec4( hk.x, hk.y, hmk.x, hmk.y.negate() );
		h0.element( idx ).assign( select( inBand, value, vec4( 0 ) ) );

	} )().compute( C * NN );
	kernel.name = 'ocean.initialSpectrum';

	return { h0, kernel, lengths, noise };

}
