// Inverse 2D FFT on the GPU: Stockham radix-2 in TSL compute, one workgroup per row (or column),
// all log2(N) stages done in workgroup shared memory with a barrier between stages.
//
// Stockham's autosort formulation (Govindaraju et al. 2008, "High Performance Discrete Fourier
// Transforms on Graphics Processors") needs no bit-reversal pass: every stage reads from one
// shared array and writes to the other in an order that leaves the result in natural order.
//
// Each element is two vec4 (four complex numbers), because the simulation packs eight real
// fields into four complex transforms (see simulation.js). One kernel launch transforms all
// rows of all cascades: dispatch [N, cascades, 1] workgroups of N/2 threads.

import { Fn, float, int, uint, vec2, vec4, workgroupArray, workgroupBarrier, workgroupId, localId, cos, sin, computeKernel } from 'three/tsl';

// complex multiply of the two complex numbers packed in a vec4 by one twiddle factor
const cmul2 = ( v, tw ) => vec4(
	v.x.mul( tw.x ).sub( v.y.mul( tw.y ) ), v.x.mul( tw.y ).add( v.y.mul( tw.x ) ),
	v.z.mul( tw.x ).sub( v.w.mul( tw.y ) ), v.z.mul( tw.y ).add( v.w.mul( tw.x ) )
);

/**
 * @param {number} N            transform size (power of two, ≤ 2 × max workgroup size)
 * @param {StorageBufferNode} A first vec4 buffer (two complex fields per element)
 * @param {StorageBufferNode} B second vec4 buffer
 * @param {boolean} vertical    false: transform rows (stride 1); true: columns (stride N)
 * @param {number} direction    +1 inverse, -1 forward
 */
export function createFFTPass( N, A, B, vertical, direction = 1 ) {

	const half = N / 2;
	const stages = Math.log2( N );
	if ( ! Number.isInteger( stages ) ) throw new Error( 'FFT size must be a power of two' );

	// two ping-pong arrays, each holding N elements × (A, B)
	const s0 = workgroupArray( 'vec4', N * 2 );
	const s1 = workgroupArray( 'vec4', N * 2 );

	const kernel = Fn( () => {

		const t = int( localId.x ); // 0 .. N/2-1
		const line = int( workgroupId.x ); // row (or column) index
		const cascade = int( workgroupId.y );
		const base = cascade.mul( N * N );
		const strideNode = vertical ? int( N ) : int( 1 );
		const start = vertical ? base.add( line ) : base.add( line.mul( N ) );
		const addr = ( e ) => start.add( e.mul( strideNode ) );

		// load two elements per thread
		const e0 = t, e1 = t.add( half );
		s0.element( e0.mul( 2 ) ).assign( A.element( addr( e0 ) ) );
		s0.element( e0.mul( 2 ).add( 1 ) ).assign( B.element( addr( e0 ) ) );
		s0.element( e1.mul( 2 ) ).assign( A.element( addr( e1 ) ) );
		s0.element( e1.mul( 2 ).add( 1 ) ).assign( B.element( addr( e1 ) ) );
		workgroupBarrier();

		let src = s0, dst = s1;
		for ( let s = 0; s < stages; s ++ ) {

			const Ns = 1 << s; // span of the sub-transforms already done
			// butterfly j = t: inputs j and j + N/2
			const jm = t.bitAnd( Ns - 1 ); // j mod Ns
			const angle = float( jm ).mul( direction * 2 * Math.PI / ( Ns * 2 ) );
			const tw = vec2( cos( angle ), sin( angle ) );

			const a0 = src.element( t.mul( 2 ) ), b0 = src.element( t.mul( 2 ).add( 1 ) );
			const a1 = cmul2( src.element( t.add( half ).mul( 2 ) ), tw ).toVar();
			const b1 = cmul2( src.element( t.add( half ).mul( 2 ).add( 1 ) ), tw ).toVar();

			// output index: expand(j, Ns, 2) = (j / Ns) * Ns * 2 + j mod Ns
			const o0 = t.shiftRight( s ).mul( Ns * 2 ).add( jm );
			const o1 = o0.add( Ns );
			dst.element( o0.mul( 2 ) ).assign( a0.add( a1 ) );
			dst.element( o0.mul( 2 ).add( 1 ) ).assign( b0.add( b1 ) );
			dst.element( o1.mul( 2 ) ).assign( a0.sub( a1 ) );
			dst.element( o1.mul( 2 ).add( 1 ) ).assign( b0.sub( b1 ) );
			workgroupBarrier();

			[ src, dst ] = [ dst, src ];

		}

		A.element( addr( e0 ) ).assign( src.element( e0.mul( 2 ) ) );
		B.element( addr( e0 ) ).assign( src.element( e0.mul( 2 ).add( 1 ) ) );
		A.element( addr( e1 ) ).assign( src.element( e1.mul( 2 ) ) );
		B.element( addr( e1 ) ).assign( src.element( e1.mul( 2 ).add( 1 ) ) );

	} );

	const node = computeKernel( kernel(), [ half ] );
	node.name = vertical ? 'ocean.fftColumns' : 'ocean.fftRows';
	return node;

}
