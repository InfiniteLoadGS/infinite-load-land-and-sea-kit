// Shared TSL helpers for reading the ocean textures: used by the surface (vertex + fragment),
// the buoyancy probes (compute) and the underwater post pass. Keeping one implementation means
// floating objects ride exactly the surface you see.

import { texture, float, vec2, vec3, vec4, uniform, max, log2, smoothstep, saturate, mix, Fn } from 'three/tsl';
import * as THREE from 'three/webgpu';

export class OceanSampler {

	/**
	 * @param {OceanSimulation} sim
	 * @param {{texture: THREE.Texture, size: number, center: THREE.Vector2}} bathymetry  seabed height map (metres, negative below sea level)
	 */
	constructor( sim, bathymetry ) {

		this.sim = sim;
		this.bathymetry = bathymetry;
		this.cascadeWeights = sim.cascades.map( () => uniform( 1 ) ); // GUI can switch cascades off
		this.bathySize = uniform( bathymetry.size );
		this.bathyCenter = uniform( bathymetry.center );
		this.shallowDamping = uniform( 1 );

	}

	// seabed height under a world xz position (metres, negative = below sea level)
	seabed( xz, level = null ) {

		if ( this.bathymetry.node ) return this.bathymetry.node( xz ); // live terrain (terrain/bridge.js)
		const uv = xz.sub( this.bathyCenter ).div( this.bathySize ).add( 0.5 );
		const t = texture( this.bathymetry.texture, uv );
		return ( level === null ? t : t.level( level ) ).r;

	}

	// Waves lose height and their horizontal motion in shallow water, so they do not pass
	// through the island. This is an artistic stand-in for shoaling: below ~2 m depth they
	// shrink to 25 %, full size from 10 m down.
	shallowFactor( xz, level = 0 ) {

		const depth = this.seabed( xz, level ).negate();
		return mix( float( 1 ), mix( 0.25, 1, smoothstep( 1.5, 10, depth ) ), this.shallowDamping );

	}

	/**
	 * Displacement (x, y, z) and ∂Dx/∂z (w) at undisplaced position xz, summed over cascades.
	 * @param xz        world xz (vec2 node)
	 * @param spacing   distance between samples in metres; picks a mip so the geometry does not alias
	 * @param fade      per-cascade fade (array of float nodes) or null
	 */
	displacement( xz, spacing = null, fade = null ) {

		const sim = this.sim;
		let sum = vec4( 0 );
		sim.cascades.forEach( ( c, i ) => {

			const uv = xz.div( c.L );
			let t = texture( sim.displacement[ i ], uv );
			const lod = spacing === null ? float( 0 ) : max( log2( spacing.mul( sim.N / c.L ) ), 0 );
			t = t.level( lod );
			let w = this.cascadeWeights[ i ];
			if ( fade ) w = w.mul( fade[ i ] );
			sum = sum.add( t.mul( w ) );

		} );
		return sum;

	}

	// slopes and displacement derivatives at undisplaced position xz: (∂h/∂x, ∂h/∂z, ∂Dx/∂x, ∂Dz/∂z)
	// level null = automatic mip (fragment shaders only)
	derivatives( xz, level = null ) {

		const sim = this.sim;
		let sum = vec4( 0 );
		sim.cascades.forEach( ( c, i ) => {

			const t = texture( sim.derivatives[ i ], xz.div( c.L ) );
			sum = sum.add( ( level === null ? t : t.level( level ) ).mul( this.cascadeWeights[ i ] ) );

		} );
		return sum;

	}

	// ∂Dx/∂z summed over cascades (stored in the displacement textures' w)
	shear( xz, level = null ) {

		const sim = this.sim;
		let sum = float( 0 );
		sim.cascades.forEach( ( c, i ) => {

			const t = texture( sim.displacement[ i ], xz.div( c.L ) );
			sum = sum.add( ( level === null ? t : t.level( level ) ).w.mul( this.cascadeWeights[ i ] ) );

		} );
		return sum;

	}

	// Jacobian of the full choppy surface, all cascades together. J < 1 where the surface is squeezed
	// together (crests), J < 0 where it folds over (breaking). This is what whitecaps are made from.
	jacobian( xz, level = null, damping = null ) {

		const d = this.derivatives( xz, level );
		const s = this.shear( xz, level );
		const k = damping ?? float( 1 );
		const dxx = d.z.mul( k ), dzz = d.w.mul( k ), dxz = s.mul( k );
		return float( 1 ).add( dxx ).mul( float( 1 ).add( dzz ) ).sub( dxz.mul( dxz ) );

	}

	// Height of the displaced surface above a world xz point. The surface moves sideways, so the
	// undisplaced point whose displaced position lands on xz is found by fixed-point iteration:
	// x0 ← x - D(x0). Three or four steps converge for any sea that is not folding over.
	heightAt( xz, iterations = 4 ) {

		const x0 = xz.toVar();
		for ( let i = 0; i < iterations; i ++ ) {

			const d = this.displacement( x0 ).mul( this.shallowFactor( x0 ) );
			x0.assign( xz.sub( d.xz ) );

		}
		return this.displacement( x0 ).mul( this.shallowFactor( x0 ) ); // .y = height, .xz = horizontal displacement

	}

}
