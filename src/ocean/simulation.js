// OceanSimulation: Tessendorf FFT ocean with several cascades, all on the GPU.
//
// Per frame, for all cascades at once:
//   1. evolve    h(k,t) = h0(k) e^{-iωt} + conj(h0(-k)) e^{iωt}, then build eight spectra
//                (height, choppy x/z, slopes, displacement derivatives) packed into four complex fields
//   2. FFT rows  (Stockham, shared memory)
//   3. FFT cols
//   4. assemble  sign fix and choppiness λ; write two rgba16float textures per cascade:
//                displacement (Dx, Dy, Dz, ∂Dx/∂z) and derivatives (∂h/∂x, ∂h/∂z, ∂Dx/∂x, ∂Dz/∂z).
//                Foam is built from these in foam.js, using all cascades together.
//
// Packing eight real fields into four complex inverse FFTs: if A(k) and B(k) are both Hermitian
// (their inverse transforms are real), then IFFT(A + iB) = a + i b, so one complex transform
// returns two real fields for the price of one (Tessendorf 2001 §4.5; Flügge 2017).

import * as THREE from 'three/webgpu';
import { Fn, float, int, ivec2, uvec2, vec2, vec4, uniform, uniformArray, instancedArray, instanceIndex,
	sqrt, cos, sin, select, max, min, exp, saturate, textureStore } from 'three/tsl';
import { createSpectrumUniforms, updateSpectrumUniforms, createInitialSpectrum, dispersionNode, cascadeVarianceCPU } from './spectrum.js';
import { createFFTPass } from './fft.js';

// Patch sizes are deliberately not integer ratios of each other, so the tiles never line up and
// repetition is hard to spot. Each cascade only keeps wavenumbers in its own band.
export const DEFAULT_CASCADES = [ 433, 71, 17.3, 4.1 ];

export function buildCascades( sizes, N ) {

	return sizes.map( ( L, i ) => {

		const next = sizes[ i + 1 ];
		const prev = sizes[ i - 1 ];
		// boundary: the next cascade takes over at 6 of its own fundamental wavelengths
		const kMax = next ? 2 * Math.PI / next * 6 : Math.PI * N / L; // last one: Nyquist
		const kMin = prev ? 2 * Math.PI / L * 6 : 0;
		return { L, kMin, kMax };

	} );

}

export const DEFAULT_PARAMS = {
	windSpeed: 9, // m/s at 10 m
	windAngle: 0.35, // radians, direction the wind blows towards (0 = +x)
	fetch: 120, // km
	gamma: 3.3, // JONSWAP peak enhancement
	type: 0, // 0 JONSWAP, 1 Phillips
	spreading: 0, // 0 Donelan-Banner, 1 cos-2s
	spreadS: 8,
	capillary: true,
	shortWave: 0.01, // m, damping length for the very shortest waves
	choppiness: 0.95, // λ in x = x0 + λ D(x0)
	foamThreshold: 0.6, // combined Jacobian below this makes foam
	foamGain: 3,
	foamDecay: 0.55, // fraction kept per second
	timeScale: 1,
};

export class OceanSimulation {

	constructor( renderer, { size = 256, cascades = DEFAULT_CASCADES, params = {}, seed = 1337 } = {} ) {

		this.renderer = renderer;
		this.N = size;
		this.params = { ...DEFAULT_PARAMS, ...params };
		this.cascades = buildCascades( cascades, size );
		this.time = 0;
		this.dirty = true;

		const N = this.N, C = this.cascades.length, NN = N * N;
		const u = this.uniforms = createSpectrumUniforms( this.params );
		u.time = uniform( 0 );
		u.dt = uniform( 1 / 60 );
		u.choppiness = uniform( this.params.choppiness );
		updateSpectrumUniforms( u, this.params );

		const init = createInitialSpectrum( N, this.cascades, u, seed );
		this.h0 = init.h0;
		this.initKernel = init.kernel;
		this.lengths = init.lengths;
		this.lengthUniforms = this.cascades.map( ( c ) => uniform( c.L ) );

		// working spectra / results: A = (Dx + i Dz, Dy + i ∂Dx/∂z), B = (∂h/∂x + i ∂h/∂z, ∂Dx/∂x + i ∂Dz/∂z)
		this.A = instancedArray( C * NN, 'vec4' );
		this.B = instancedArray( C * NN, 'vec4' );

		this.evolveKernel = this._createEvolve();
		this.fftRows = createFFTPass( N, this.A, this.B, false, 1 );
		this.fftCols = createFFTPass( N, this.A, this.B, true, 1 );

		// output textures, two per cascade, repeating, mipmapped (the mips keep distant normals from sparkling)
		const makeTex = ( name ) => {

			const t = new THREE.StorageTexture( N, N );
			t.type = THREE.HalfFloatType;
			t.format = THREE.RGBAFormat;
			t.wrapS = t.wrapT = THREE.RepeatWrapping;
			t.magFilter = THREE.LinearFilter;
			t.minFilter = THREE.LinearMipmapLinearFilter;
			t.generateMipmaps = true;
			t.anisotropy = 8;
			t.name = name;
			return t;

		};
		this.displacement = this.cascades.map( ( _, i ) => makeTex( 'ocean.displacement' + i ) );
		this.derivatives = this.cascades.map( ( _, i ) => makeTex( 'ocean.derivatives' + i ) );
		this.assembleKernels = this.cascades.map( ( _, i ) => this._createAssemble( i ) );

	}

	_createEvolve() {

		const N = this.N, NN = N * N, C = this.cascades.length, u = this.uniforms;
		const { h0, A, B, lengths } = this;

		const kernel = Fn( () => {

			const idx = int( instanceIndex );
			const c = idx.div( NN );
			const local = idx.mod( NN );
			const n = local.mod( N ), m = local.div( N );
			const dk = float( 2 * Math.PI ).div( lengths.element( c ) );
			const kx = float( n.sub( N / 2 ) ).mul( dk );
			const kz = float( m.sub( N / 2 ) ).mul( dk );
			const k = sqrt( kx.mul( kx ).add( kz.mul( kz ) ) );
			const kInv = select( k.greaterThan( 1e-6 ), float( 1 ).div( k ), float( 0 ) );

			const { w } = dispersionNode( k, u.capillary );
			const phase = w.mul( u.time );
			const cs = cos( phase ), sn = sin( phase );

			// h(k,t) = h0(k) e^{-iωt} + conj(h0(-k)) e^{+iωt}
			// The first term travels along +k (with the wind), its partner along -k, and the
			// sum is Hermitian, h(-k,t) = conj(h(k,t)), so the inverse FFT is a real height field.
			const s = h0.element( idx );
			const hr = s.x.mul( cs ).add( s.y.mul( sn ) ).add( s.z.mul( cs ).sub( s.w.mul( sn ) ) );
			const hi = s.y.mul( cs ).sub( s.x.mul( sn ) ).add( s.w.mul( cs ).add( s.z.mul( sn ) ) );
			const h = vec2( hr, hi ).toVar();
			const ih = vec2( h.y.negate(), h.x ).toVar(); // i·h

			// spectra of the fields we need (multiplying by i·k is a derivative)
			const Dx = ih.mul( kx.mul( kInv ) ); // horizontal displacement, i k/|k| h
			const Dz = ih.mul( kz.mul( kInv ) );
			const hx = ih.mul( kx ); // ∂h/∂x
			const hz = ih.mul( kz ); // ∂h/∂z
			const Dxx = h.mul( kx.mul( kx ).mul( kInv ).negate() ); // ∂Dx/∂x
			const Dzz = h.mul( kz.mul( kz ).mul( kInv ).negate() ); // ∂Dz/∂z
			const Dxz = h.mul( kx.mul( kz ).mul( kInv ).negate() ); // ∂Dx/∂z (= ∂Dz/∂x)

			// pack F + i·G
			const pack = ( F, G ) => vec2( F.x.sub( G.y ), F.y.add( G.x ) );
			const p1 = pack( Dx, Dz ), p2 = pack( h, Dxz ), p3 = pack( hx, hz ), p4 = pack( Dxx, Dzz );
			A.element( idx ).assign( vec4( p1, p2 ) );
			B.element( idx ).assign( vec4( p3, p4 ) );

		} )().compute( C * NN );
		kernel.name = 'ocean.evolve';
		return kernel;

	}

	_createAssemble( c ) {

		const N = this.N, NN = N * N, u = this.uniforms;
		const { A, B } = this;
		const disp = this.displacement[ c ], deriv = this.derivatives[ c ];

		const kernel = Fn( () => {

			const local = int( instanceIndex );
			const idx = local.add( c * NN );
			const x = local.mod( N ), z = local.div( N );
			// the spectrum is stored centred (k index n - N/2), which multiplies the result by (-1)^(x+z)
			const sign = select( x.add( z ).bitAnd( 1 ).equal( 0 ), float( 1 ), float( - 1 ) );
			const a = A.element( idx ).mul( sign );
			const b = B.element( idx ).mul( sign );
			const lam = u.choppiness;

			const Dx = a.x.mul( lam ), Dz = a.y.mul( lam ), Dy = a.z, Dxz = a.w.mul( lam );
			const Dxx = b.z.mul( lam ), Dzz = b.w.mul( lam );

			const coord = uvec2( x, z );
			textureStore( disp, coord, vec4( Dx, Dy, Dz, Dxz ) ).toWriteOnly();
			textureStore( deriv, coord, vec4( b.x, b.y, Dxx, Dzz ) ).toWriteOnly();

		} )().compute( NN );
		kernel.name = 'ocean.assemble' + c;
		return kernel;

	}

	// Call after changing anything in params that affects the spectrum.
	setParams( p ) {

		Object.assign( this.params, p );
		updateSpectrumUniforms( this.uniforms, this.params );
		this.uniforms.choppiness.value = this.params.choppiness;
		this.dirty = true;

	}

	update( dt ) {

		const r = this.renderer;
		dt = Math.min( dt, 0.1 );
		this.time += dt * this.params.timeScale;
		this.uniforms.time.value = this.time;
		this.uniforms.choppiness.value = this.params.choppiness;

		if ( this.dirty ) {

			r.compute( this.initKernel );
			this.dirty = false;

		}
		const C = this.cascades.length;
		r.compute( this.evolveKernel );
		r.compute( this.fftRows, [ this.N, C, 1 ] );
		r.compute( this.fftCols, [ this.N, C, 1 ] );
		for ( const k of this.assembleKernels ) r.compute( k );

	}

	// Significant wave height Hs = 4σ, from the same discrete spectrum the GPU uses.
	significantWaveHeight() {

		let v = 0;
		for ( const c of this.cascades ) v += cascadeVarianceCPU( this.params, c.L, this.N, c.kMin, c.kMax );
		return 4 * Math.sqrt( v );

	}

	dispose() {

		for ( const t of [ ...this.displacement, ...this.derivatives ] ) t.dispose();

	}

}
