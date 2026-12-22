// Solid rocks, logs and tree trunks for characters and animals.
//
// Placement happens on the GPU, so after each few metres of walking the big objects around the character are copied back
// (a few kilobytes, never waited for). Each rock and log carries a small height map of its real top, baked from the scan, so
// a character stands on the actual shape: low ones are stepped over, higher ones block until you jump on.
//
//   colliders.ground( x, z, fromY )   what is underfoot: the land, or the top of something you could be standing on
//   colliders.resolve( position )     pushes a position out of anything solid; call it after moving
//
// Any moving thing can use them: they need only a position.

import * as THREE from 'three/webgpu';

const fract = ( x ) => x - Math.floor( x );

export class Colliders {

	constructor( heightAt, kinds, meshes ) { Object.assign( this, { heightAt, kinds, meshes, items: [], step: 0.42, enabled: true } ); }

	/** solids: Float32Array of [ x, y, z, r, kind, turn, scale, pitch ] per object; trunks: [ x, y, z, r ] per tree. r = 0 is empty. */
	set( solids, trunks ) {

		const items = [];
		for ( let i = 0; i < solids.length; i += 8 ) {

			if ( ! ( solids[ i + 3 ] > 0 ) ) continue;
			const kind = this.kinds[ Math.round( solids[ i + 4 ] ) ], turn = solids[ i + 5 ], a = turn * Math.PI * 2, scale = solids[ i + 6 ], log = kind.type === 'log', rock = kind.type === 'rock';
			items.push( { x: solids[ i ], y: solids[ i + 1 ], z: solids[ i + 2 ], c: Math.cos( a ), s: Math.sin( a ), log, rise: Math.tan( solids[ i + 7 ] ), reach: scale * 1.1, map: this.meshes[ kind.name + '0' ].map,
				sx: scale * ( rock ? fract( turn * 7.1 ) * 0.34 + 0.83 : 1 ), sy: scale * ( rock ? fract( turn * 13.7 ) * 0.45 + 0.72 : 1 ), sz: scale } );

		}
		if ( trunks ) for ( let i = 0; i < trunks.length; i += 4 ) if ( trunks[ i + 3 ] > 0 ) items.push( { x: trunks[ i ], y: trunks[ i + 1 ], z: trunks[ i + 2 ], trunk: trunks[ i + 3 ], reach: trunks[ i + 3 ] } );
		this.items = items;

	}

	/** Height of an object's top at a world point, or −∞ beside it. */
	top( it, x, z ) {

		const dx = x - it.x, dz = z - it.z;
		if ( dx * dx + dz * dz > it.reach * it.reach ) return - Infinity;
		if ( it.trunk ) return Infinity;
		const lx = ( dx * it.c - dz * it.s ) / it.sx, lz = ( dz * it.c + dx * it.s ) / it.sz, m = it.map, u = ( lx / m.ex + 1 ) / 2 * m.k - 0.5, v = ( lz / m.ez + 1 ) / 2 * m.k - 0.5;
		if ( u < - 0.5 || v < - 0.5 || u > m.k - 0.5 || v > m.k - 0.5 ) return - Infinity;
		const i = Math.min( m.k - 2, Math.max( 0, Math.floor( u ) ) ), j = Math.min( m.k - 2, Math.max( 0, Math.floor( v ) ) ), p = Math.min( 1, Math.max( 0, u - i ) ), q = Math.min( 1, Math.max( 0, v - j ) );
		let h = 0, w = 0;
		for ( const [ a, b, f ] of [ [ 0, 0, ( 1 - p ) * ( 1 - q ) ], [ 1, 0, p * ( 1 - q ) ], [ 0, 1, ( 1 - p ) * q ], [ 1, 1, p * q ] ] ) { const e = m.h[ ( j + b ) * m.k + i + a ]; if ( e > - 9000 ) { h += e * f; w += f; } }
		return w < 0.35 ? - Infinity : it.y + h / w / 1000 * it.sy + lx * it.sx * it.rise;

	}

	ground( x, z, fromY = Infinity ) {

		let g = this.heightAt( x, z );
		if ( this.enabled ) for ( const it of this.items ) if ( ! it.trunk ) { const t = this.top( it, x, z ); if ( t > g && t <= fromY + this.step ) g = t; }
		return g;

	}

	/** Moves `p` ( feet position ) out of solids it cannot step onto. Returns true if something was in the way. */
	resolve( p, radius = 0.24 ) {

		if ( ! this.enabled ) return false;
		let hit = false;
		for ( const it of this.items ) {

			let dx = p.x - it.x, dz = p.z - it.z;
			if ( dx * dx + dz * dz > ( it.reach + radius ) ** 2 ) continue;
			if ( it.trunk ) {

				const d = Math.hypot( dx, dz ) || 1e-3, push = it.trunk + radius - d;
				if ( push > 0 && p.y < it.y + 6 ) { p.x += dx / d * push; p.z += dz / d * push; hit = true; }
				continue;

			}
			// away from a rock's middle, or sideways off a log; its own surface decides how far
			if ( it.log ) { const along = dx * it.c - dz * it.s; dx -= along * it.c; dz += along * it.s; }
			const d = Math.hypot( dx, dz ) || 1e-3; dx /= d; dz /= d;
			for ( let k = 0; k < 40; k ++ ) {

				if ( this.top( it, p.x - dx * radius, p.z - dz * radius ) <= p.y + this.step && this.top( it, p.x, p.z ) <= p.y + this.step ) break;
				p.x += dx * 0.03; p.z += dz * 0.03; hit = true;

			}

		}
		return hit;

	}

}
