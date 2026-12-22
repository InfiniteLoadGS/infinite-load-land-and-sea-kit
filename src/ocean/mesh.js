// Camera-centred polar grid ("radial clipmap") that reaches the horizon.
//
// Rings get geometrically wider with distance, so vertex density on screen stays roughly even:
// dense where you are, sparse far away, with no seams or LOD popping (there is only one mesh).
// The grid follows the camera in x/z; the vertex shader moves each vertex by the FFT displacement
// sampled at its world position, picking a mip level that matches the local vertex spacing.

import * as THREE from 'three/webgpu';

/**
 * @param {object} o
 * @param {number} o.segments  vertices around each ring
 * @param {number} o.rings     number of rings
 * @param {number} o.inner     spacing of the first ring (m)
 * @param {number} o.radius    outer radius (m)
 */
export function createPolarGrid( { segments = 512, rings = 360, inner = 0.12, radius = 30000 } = {} ) {

	// solve inner * (q^rings - 1) / (q - 1) = radius for the growth factor q
	let lo = 1.0000001, hi = 1.5;
	for ( let i = 0; i < 80; i ++ ) {

		const q = ( lo + hi ) / 2;
		const r = inner * ( Math.pow( q, rings ) - 1 ) / ( q - 1 );
		if ( r > radius ) hi = q; else lo = q;

	}
	const q = ( lo + hi ) / 2;

	const count = 1 + rings * segments;
	const position = new Float32Array( count * 3 );
	const spacing = new Float32Array( count );
	spacing[ 0 ] = inner;
	let v = 1;
	for ( let r = 1; r <= rings; r ++ ) {

		const radiusR = inner * ( Math.pow( q, r ) - 1 ) / ( q - 1 );
		const radial = inner * Math.pow( q, r - 1 );
		const arc = radiusR * 2 * Math.PI / segments;
		for ( let s = 0; s < segments; s ++ ) {

			// alternate rings are rotated half a step, which gives better shaped triangles
			const a = ( s + ( r % 2 ) * 0.5 ) / segments * Math.PI * 2;
			position[ v * 3 ] = Math.cos( a ) * radiusR;
			position[ v * 3 + 2 ] = Math.sin( a ) * radiusR;
			spacing[ v ] = Math.max( radial, arc );
			v ++;

		}

	}

	const index = [];
	for ( let s = 0; s < segments; s ++ ) index.push( 0, 1 + ( s + 1 ) % segments, 1 + s );
	for ( let r = 1; r < rings; r ++ ) {

		const a0 = 1 + ( r - 1 ) * segments, b0 = 1 + r * segments;
		const odd = r % 2 === 1; // ring r is offset by half a step
		for ( let s = 0; s < segments; s ++ ) {

			const s1 = ( s + 1 ) % segments;
			const a = a0 + s, a1 = a0 + s1, b = b0 + s, b1 = b0 + s1;
			if ( odd ) index.push( a, b1, b, a, a1, b1 ); else index.push( a, a1, b, a1, b1, b );

		}

	}

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.BufferAttribute( position, 3 ) );
	g.setAttribute( 'spacing', new THREE.BufferAttribute( spacing, 1 ) );
	g.setIndex( count > 65535 ? new THREE.Uint32BufferAttribute( index, 1 ) : new THREE.Uint16BufferAttribute( index, 1 ) );
	g.boundingSphere = new THREE.Sphere( new THREE.Vector3(), radius );
	return { geometry: g, growth: q };

}
