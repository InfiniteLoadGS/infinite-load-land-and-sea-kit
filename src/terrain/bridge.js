// Everything that joins the terrain to the FFT ocean. The ocean's own files need one line for this
// (OceanSampler.seabed asks `bathymetry.node` when there is one).

import * as THREE from 'three/webgpu';

// The seabed the ocean reads for wave damping, shoreline foam and shallow water: the live terrain, any distance out.
export function terrainBathymetry( terrain ) {

	return { size: 1, center: new THREE.Vector2(), texture: null, node: ( xz ) => terrain.seabedNode( xz ) };

}

// Lets a floating body touch the ground: hulls run aground on beaches and crates wash up, instead of passing through.
export function groundBody( body, terrain, { bottom = body.draft / 2, friction = 1.4 } = {} ) {

	const prev = body.extraForces, n = body.points.length, rel = new THREE.Vector3(), pv = new THREE.Vector3(), f = new THREE.Vector3();
	body.aground = false;
	body.extraForces = ( force, torque, dt, b ) => {

		if ( prev ) prev( force, torque, dt, b );
		b.aground = false;
		for ( let i = 0; i < n; i ++ ) {

			const w = b.world[ i ], pen = terrain.height( w.x, w.z, - 100 ) - ( w.y - bottom );
			if ( pen <= 0 ) continue;
			b.aground = true;
			rel.subVectors( w, b.object.position );
			pv.crossVectors( b.angular, rel ).add( b.velocity );
			const m = b.mass / n, N = Math.max( 0, m * ( 55 * Math.min( pen, 0.6 ) - 7 * Math.min( pv.y, 0 ) ) ); // spring and damper, never sticky
			f.set( - pv.x, 0, - pv.z );
			f.multiplyScalar( Math.min( friction * N / Math.max( f.length(), 0.05 ), m * 6 ) );
			f.y += N;
			force.add( f );
			torque.add( rel.clone().cross( f ) );

		}

	};

}

// A headland for the lighthouse: near the sea, high enough to matter, level enough to build on, and off to one side of the view.
export function findHeadland( terrain ) {

	const o = terrain.harbour, d = terrain.landDirection, base = Math.atan2( d.y, d.x );
	let best = null;
	for ( let r = 280; r < 1500; r += 24 ) for ( let a = - 0.9; a <= 0.9; a += 0.035 ) {

		const x = o.x + Math.cos( base + a ) * r, z = o.y + Math.sin( base + a ) * r, h = terrain.height( x, z, - 1 );
		if ( h < 5 || h > 75 ) continue;
		const e = 10, slope = Math.hypot( terrain.height( x + e, z ) - terrain.height( x - e, z ), terrain.height( x, z + e ) - terrain.height( x, z - e ) ) / ( 2 * e );
		if ( slope > 0.5 ) continue;
		let sea = 0;
		for ( let k = 0; k < 16; k ++ ) for ( const q of [ 45, 90 ] ) if ( terrain.height( x + Math.cos( k / 8 * Math.PI ) * q, z + Math.sin( k / 8 * Math.PI ) * q ) < 0 ) sea ++;
		const score = sea * 0.06 + Math.min( h, 40 ) * 0.02 - slope * 1.2 - Math.abs( Math.abs( a ) - 0.32 ) * 1.3 - Math.abs( r - 600 ) / 900;
		if ( ! best || score > best.score ) best = { x, z, h, score };

	}
	return best;

}
