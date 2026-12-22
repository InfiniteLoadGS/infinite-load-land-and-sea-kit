// Persistent, advected whitecap foam in a world-space window that follows the camera.
//
// Each frame a compute pass:
//   1. reads last frame's foam at the upwind position (semi-Lagrangian advection by the surface drift),
//   2. lets it decay (foam bubbles burst over a few seconds),
//   3. adds fresh foam where the Jacobian of the *combined* cascades drops below a threshold.
// Using all cascades together matters: each cascade only holds part of the slope, so only their sum
// folds over the way a real breaking crest does, and coverage then grows with wind speed by itself.
//
// The window is snapped to whole texels as it moves, so stored foam does not smear. Outside the window
// the surface shader falls back to instantaneous crest foam computed per pixel the same way.

import * as THREE from 'three/webgpu';
import { Fn, float, int, vec2, vec4, uvec2, uniform, instancedArray, instanceIndex, saturate, max, mix, floor, clamp, textureStore, select, exp } from 'three/tsl';

export class FoamField {

	constructor( renderer, sampler, { resolution = 1024, extent = 320 } = {} ) {

		this.renderer = renderer;
		this.M = resolution;
		this.extent = extent;
		this.texel = extent / resolution;
		const M = this.M, MM = M * M;

		this.bufA = instancedArray( MM, 'vec2' );
		this.bufB = instancedArray( MM, 'vec2' );
		this.texture = new THREE.StorageTexture( M, M );
		this.texture.type = THREE.HalfFloatType;
		this.texture.magFilter = THREE.LinearFilter;
		this.texture.minFilter = THREE.LinearMipmapLinearFilter;
		this.texture.generateMipmaps = true;
		this.texture.wrapS = this.texture.wrapT = THREE.ClampToEdgeWrapping;

		this.u = {
			origin: uniform( new THREE.Vector2() ), // world xz of texel (0,0) corner, this frame
			prevOrigin: uniform( new THREE.Vector2() ),
			drift: uniform( new THREE.Vector2() ), // metres moved by the surface since last frame
			decay: uniform( 0.99 ), // fraction kept this frame
			threshold: uniform( 0.6 ),
			gain: uniform( 1.5 ),
			extent: uniform( extent ),
			reset: uniform( 1 ),
			wakeDecay: uniform( 0.99 ),
		};

		// Boat foam lives in its own channel with a longer life. Each source is a stroke (a segment painted this
		// frame), so a fast boat leaves an unbroken line at any frame rate: seg = ax, az, bx, bz; shape = radius, strength.
		this.sources = Array.from( { length: 5 }, () => ( { seg: uniform( new THREE.Vector4() ), shape: uniform( new THREE.Vector4( 1, 0, 0, 0 ) ) } ) );
		this.wakeKeep = 0.8; // fraction kept per second

		const make = ( src, dst ) => Fn( () => {

			const u = this.u;
			const i = int( instanceIndex );
			const ix = i.mod( M ), iz = i.div( M );
			const world = u.origin.add( vec2( float( ix ).add( 0.5 ), float( iz ).add( 0.5 ) ).mul( this.texel ) );

			// advection: where was this water a frame ago? bilinear read from last frame's buffer
			const p = world.sub( u.drift ).sub( u.prevOrigin ).div( this.texel ).sub( 0.5 );
			const p0 = floor( p );
			const f = p.sub( p0 );
			const read = ( ox, oz ) => {

				const qx = int( p0.x ).add( ox ), qz = int( p0.y ).add( oz );
				const inside = qx.greaterThanEqual( 0 ).and( qx.lessThan( M ) ).and( qz.greaterThanEqual( 0 ) ).and( qz.lessThan( M ) );
				const idx = clamp( qz, 0, M - 1 ).mul( M ).add( clamp( qx, 0, M - 1 ) );
				return select( inside, src.element( idx ), vec2( 0 ) );

			};
			const old = mix( mix( read( 0, 0 ), read( 1, 0 ), f.x ), mix( read( 0, 1 ), read( 1, 1 ), f.x ), f.y ).mul( float( 1 ).sub( u.reset ) );

			// fresh foam from the combined Jacobian
			const J = sampler.jacobian( world, 0, sampler.shallowFactor( world ) );
			const fresh = saturate( u.threshold.sub( J ).mul( u.gain ) );
			let painted = float( 0 );
			for ( const { seg, shape } of this.sources ) {

				const ab = seg.zw.sub( seg.xy ), ap = world.sub( seg.xy );
				const h = saturate( ap.dot( ab ).div( max( ab.dot( ab ), 1e-5 ) ) );
				const d = ap.sub( ab.mul( h ) ).div( shape.x );
				painted = max( painted, shape.y.mul( exp( d.dot( d ).negate() ) ) );

			}
			const value = vec2( max( old.x.mul( u.decay ), fresh ), max( old.y.mul( u.wakeDecay ), saturate( painted ) ) ).toVar();
			dst.element( i ).assign( value );
			textureStore( this.texture, uvec2( ix, iz ), vec4( value, 0, 1 ) ).toWriteOnly();

		} )().compute( MM );

		this.kernels = [ make( this.bufA, this.bufB ), make( this.bufB, this.bufA ) ];
		this.flip = 0;
		this.first = true;

	}

	/**
	 * @param {number} dt
	 * @param {THREE.Vector3} center   camera position
	 * @param {object} params          sim params (foamThreshold, foamGain, foamDecay, windSpeed, windAngle, timeScale)
	 */
	update( dt, center, params ) {

		const u = this.u, t = this.texel;
		const simDt = dt * params.timeScale;
		u.prevOrigin.value.copy( u.origin.value );
		u.origin.value.set( Math.floor( center.x / t ) * t - this.extent / 2, Math.floor( center.z / t ) * t - this.extent / 2 );
		// surface drift ~3 % of the wind speed, downwind (a rough Stokes drift + wind-driven current)
		const drift = 0.03 * params.windSpeed * simDt;
		u.drift.value.set( Math.cos( params.windAngle ) * drift, Math.sin( params.windAngle ) * drift );
		u.decay.value = Math.pow( params.foamDecay, simDt );
		u.wakeDecay.value = Math.pow( this.wakeKeep, simDt );
		u.threshold.value = params.foamThreshold;
		u.gain.value = params.foamGain;
		u.reset.value = this.first ? 1 : 0;
		this.first = false;
		this.renderer.compute( this.kernels[ this.flip ] );
		this.flip ^= 1;

	}

}
