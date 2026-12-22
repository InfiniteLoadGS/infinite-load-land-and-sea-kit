// Height queries for gameplay: how high is the ground at (x, z), and which way does it face?
//
// The terrain lives on the GPU, so the CPU keeps four small nested copies of it around the camera (0.5, 2, 8 and 64 m
// cells). They are refreshed without stalling when the camera has moved far enough. `height()` is then an
// ordinary synchronous function, cheap enough to call for every wheel, foot or crate.

import * as THREE from 'three/webgpu';
import { Fn, float, int, vec2, uniform, instancedArray, globalId, computeKernel, log2, max, ceil, clamp } from 'three/tsl';

const K = 256;

export class TerrainQueries {

	constructor( renderer, clip ) {

		this.renderer = renderer;
		this.clip = clip;
		this.grids = [ 0.5, 2, 8, 64 ].map( ( cell ) => {

			const lv = Math.min( Math.max( Math.log2( cell / clip.t0 ), 0 ), clip.L - 1 );
			const buffer = instancedArray( K * K, 'vec2' ), origin = uniform( new THREE.Vector2() );
			const kernel = computeKernel( Fn( () => {

				const xz = vec2( float( globalId.x ), float( globalId.y ) ).mul( cell ).add( origin ).toVar();
				// the wanted level, or a coarser one while it is still streaming in
				const l = clamp( max( float( Math.round( lv ) ), ceil( clip.u.floorLevel ) ), 0, clip.L - 1 ).toVar();
				buffer.element( int( globalId.y ).mul( K ).add( int( globalId.x ) ) ).assign( vec2( clip.heightExact( xz, l ), clip.fetch( clip.attr, xz, l ).w ) );

			} )(), [ 8, 8, 1 ] );
			return { cell, buffer, origin, kernel, data: null, x: 0, z: 0, busy: false, stale: true };

		} );

	}

	invalidate() { for ( const g of this.grids ) g.stale = true; }

	refresh( g, cam ) {

		const x = Math.round( cam.x / g.cell / 16 ) * 16 * g.cell - K / 2 * g.cell, z = Math.round( cam.z / g.cell / 16 ) * 16 * g.cell - K / 2 * g.cell;
		if ( g.busy || ( ! g.stale && g.data && x === g.x && z === g.z ) ) return null;
		g.origin.value.set( x, z );
		g.busy = true;
		// keep refreshing while tiles are still arriving
		const settled = this.clip.u.floorLevel.value === 0;
		this.renderer.compute( g.kernel, [ K / 8, K / 8, 1 ] );
		return this.renderer.getArrayBufferAsync( g.buffer.value ).then( ( b ) => {

			g.data = new Float32Array( b ); g.x = x; g.z = z; g.busy = false; g.stale = ! settled;

		} ).catch( () => { g.busy = false; } );

	}

	update( cam ) { for ( const g of this.grids ) this.refresh( g, cam ); }
	async sync( cam ) { for ( const g of this.grids ) { g.stale = true; await this.refresh( g, cam ); } }

	/** Ground height at a world point (m above the sea), or `fallback` where nothing is loaded. */
	height( x, z, fallback = 0 ) { return this._read( x, z, 0, fallback ); }

	/** Depth of the river at a world point (m), negative on dry land. */
	riverDepth( x, z ) { return this._read( x, z, 1, - 4 ); }

	_read( x, z, ch, fallback ) {

		for ( const g of this.grids ) {

			if ( ! g.data ) continue;
			const u = ( x - g.x ) / g.cell, v = ( z - g.z ) / g.cell;
			if ( u < 0 || v < 0 || u >= K - 1 || v >= K - 1 ) continue;
			const i = u | 0, j = v | 0, a = u - i, b = v - j, d = g.data, k = ( j * K + i ) * 2 + ch, R = K * 2;
			return ( d[ k ] * ( 1 - a ) + d[ k + 2 ] * a ) * ( 1 - b ) + ( d[ k + R ] * ( 1 - a ) + d[ k + R + 2 ] * a ) * b;

		}
		return fallback;

	}

	/** Unit surface normal at a world point. */
	normal( x, z, out = new THREE.Vector3(), e = 1 ) {

		return out.set( this.height( x - e, z ) - this.height( x + e, z ), 2 * e, this.height( x, z - e ) - this.height( x, z + e ) ).normalize();

	}

	/** Distance along a ray to the ground, or null. */
	raycast( origin, dir, far = 5000 ) {

		let t = 0, prev = 0;
		while ( t < far ) {

			const gap = origin.y + dir.y * t - this.height( origin.x + dir.x * t, origin.z + dir.z * t, - Infinity );
			if ( gap <= 0 ) {

				let a = prev, b = t;
				for ( let i = 0; i < 16; i ++ ) { const m = ( a + b ) / 2; if ( origin.y + dir.y * m > this.height( origin.x + dir.x * m, origin.z + dir.z * m ) ) a = m; else b = m; }
				return b;

			}
			prev = t;
			t += Math.max( 0.5, gap * 0.4 );

		}
		return null;

	}

}
