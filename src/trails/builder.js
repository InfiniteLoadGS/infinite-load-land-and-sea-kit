// A small mesh writer for things made of timber and stone. Everything one builder makes ends up in one geometry: one draw call.
//
// Vertices carry `uv` in metres along the grain, `tint` ( colour ) and `kind` ( x: 0 wood, 1 stone, 2 paint, 3 lettering; y: height above the
// ground in metres, for moss and splashed mud ).

import * as THREE from 'three/webgpu';

const v = new THREE.Vector3(), nrm = new THREE.Vector3(), nm = new THREE.Matrix3();

export class Builder {

	constructor() { this.p = []; this.n = []; this.uv = []; this.tint = []; this.kind = []; this.i = []; }

	_v( m, x, y, z, nx, ny, nz, u, w, tint, kind, foot ) {

		v.set( x, y, z ).applyMatrix4( m ); nrm.set( nx, ny, nz ).applyMatrix3( nm ).normalize();
		this.p.push( v.x, v.y, v.z ); this.n.push( nrm.x, nrm.y, nrm.z ); this.uv.push( u, w ); this.tint.push( ...tint ); this.kind.push( kind, v.y - foot );
		return this.p.length / 3 - 1;

	}

	/** A plank or post: size [ x, y, z ] centred on the origin of matrix m, with its grain along the longest side. `taper`: how much narrower the top is. */
	box( m, [ sx, sy, sz ], { tint = [ 1, 1, 1 ], kind = 0, foot = - 1e3, seed = 0, taper = 0 } = {} ) {

		nm.getNormalMatrix( m );
		const s = [ sx / 2, sy / 2, sz / 2 ], long = sx >= sy && sx >= sz ? 0 : sy >= sz ? 1 : 2;
		for ( let a = 0; a < 3; a ++ ) for ( const d of [ - 1, 1 ] ) {

			const b = ( a + 1 ) % 3, c = ( a + 2 ) % 3, ids = [];
			for ( const [ q, r ] of [ [ - 1, - 1 ], [ 1, - 1 ], [ 1, 1 ], [ - 1, 1 ] ] ) {

				const e = [ 0, 0, 0 ]; e[ a ] = d * s[ a ]; e[ b ] = q * s[ b ]; e[ c ] = r * s[ c ];
				if ( taper && e[ 1 ] > 0 ) { e[ 0 ] *= 1 - taper; e[ 2 ] *= 1 - taper; }
				const n = [ 0, 0, 0 ]; n[ a ] = d;
				const along = a === long ? e[ b ] : e[ long ], across = a === long ? e[ c ] : e[ b === long ? c : b ];
				ids.push( this._v( m, ...e, ...n, along + seed * 7.3, across + a * 0.37 + seed * 3.1, tint, a === long ? kind + 0.4 * ( kind === 0 ? 1 : 0 ) : kind, foot ) ); // .4 marks end grain

			}
			if ( d > 0 ) this.i.push( ids[ 0 ], ids[ 1 ], ids[ 2 ], ids[ 0 ], ids[ 2 ], ids[ 3 ] ); else this.i.push( ids[ 0 ], ids[ 2 ], ids[ 1 ], ids[ 0 ], ids[ 3 ], ids[ 2 ] );

		}

	}

	/** A round pole along y. */
	pole( m, radius, height, { sides = 8, tint = [ 1, 1, 1 ], kind = 0, foot = - 1e3, seed = 0, taper = 0.1 } = {} ) {

		nm.getNormalMatrix( m );
		const ring = [];
		for ( const t of [ 0, 1 ] ) for ( let k = 0; k <= sides; k ++ ) { const a = k / sides * Math.PI * 2, r = radius * ( 1 - taper * t ), c = Math.cos( a ), s = Math.sin( a ); ring.push( this._v( m, c * r, t * height, s * r, c, 0, s, t * height + seed * 7.3, k / sides * radius * 6.28 + seed, tint, kind, foot ) ); }
		for ( let k = 0; k < sides; k ++ ) { const a = ring[ k ], b = ring[ k + 1 ], c = ring[ sides + 1 + k ], d = ring[ sides + 2 + k ]; this.i.push( a, c, b, b, c, d ); }
		const top = [], r = radius * ( 1 - taper ), mid = this._v( m, 0, height * 1.0 + radius * 0.25, 0, 0, 1, 0, 0, 0, tint, kind + ( kind === 0 ? 0.4 : 0 ), foot );
		for ( let k = 0; k <= sides; k ++ ) { const a = k / sides * Math.PI * 2; top.push( this._v( m, Math.cos( a ) * r, height, Math.sin( a ) * r, Math.cos( a ) * 0.4, 1, Math.sin( a ) * 0.4, Math.cos( a ) * r, Math.sin( a ) * r, tint, kind + ( kind === 0 ? 0.4 : 0 ), foot ) ); }
		for ( let k = 0; k < sides; k ++ ) this.i.push( mid, top[ k + 1 ], top[ k ] );

	}

	/** A worn stone: a squashed, lumpy ball with a flattened top. size: [ x, y, z ] radii. */
	stone( m, [ sx, sy, sz ], { seed = 0, tint = [ 1, 1, 1 ], foot = - 1e3, flat = 0.55 } = {} ) {

		const g = Builder.ball ??= new THREE.IcosahedronGeometry( 1, 2 ), P = g.attributes.position, map = new Map(), at = [], idx = [];
		for ( let k = 0; k < P.count; k ++ ) { const key = [ P.getX( k ), P.getY( k ), P.getZ( k ) ].map( ( e ) => e.toFixed( 3 ) ).join(); if ( ! map.has( key ) ) { map.set( key, at.length ); at.push( new THREE.Vector3().fromBufferAttribute( P, k ) ); } idx.push( map.get( key ) ); }
		for ( const q of at ) { const l = 1 + 0.13 * Math.sin( q.x * 3.1 + seed * 5 ) + 0.11 * Math.sin( q.z * 3.7 + seed * 9 ) + 0.07 * Math.sin( ( q.x + q.z ) * 6 + seed * 3 ); q.x *= l; q.z *= l; q.y = Math.min( q.y, flat + 0.05 * Math.sin( q.x * 4 + seed ) ) / flat; q.multiply( v.set( sx, sy, sz ) ); }
		const N = at.map( () => new THREE.Vector3() ), a = new THREE.Vector3(), b = new THREE.Vector3();
		for ( let k = 0; k < idx.length; k += 3 ) { const [ A, B, C ] = [ at[ idx[ k ] ], at[ idx[ k + 1 ] ], at[ idx[ k + 2 ] ] ]; a.subVectors( B, A ).cross( b.subVectors( C, A ) ); N[ idx[ k ] ].add( a ); N[ idx[ k + 1 ] ].add( a ); N[ idx[ k + 2 ] ].add( a ); }
		nm.getNormalMatrix( m );
		const o = this.p.length / 3; at.forEach( ( q, k ) => { const n = N[ k ].normalize(); this._v( m, q.x, q.y, q.z, n.x, n.y, n.z, q.x + seed * 3, q.z + q.y, tint, 1, foot ); } );
		for ( const k of idx ) this.i.push( o + k );

	}

	/** A signpost arm, pointing along +x from its left end. row: which line of the lettering sheet. */
	arm( m, length, height, thick, row, rows, { tint = [ 1, 1, 1 ], foot = 0, seed = 0, flip = false } = {} ) {

		nm.getNormalMatrix( m );
		const h = height / 2, tip = height * 0.55, out = [ [ 0, - h ], [ length - tip, - h ], [ length, 0 ], [ length - tip, h ], [ 0, h ] ];
		for ( const s of [ 1, - 1 ] ) { // the two lettered faces

			const ids = out.map( ( [ x, y ] ) => { const u = x / length; return this._v( m, x, y, s * thick / 2, 0, 0, s, ( s > 0 ) !== flip ? u : 1 - u, ( row + 0.5 - y / height ) / rows, tint, 3, foot ); } );
			for ( const [ a, b, c ] of [ [ 0, 1, 2 ], [ 0, 2, 3 ], [ 0, 3, 4 ] ] ) s > 0 ? this.i.push( ids[ a ], ids[ b ], ids[ c ] ) : this.i.push( ids[ a ], ids[ c ], ids[ b ] );

		}
		out.forEach( ( [ x, y ], k ) => { const [ X, Y ] = out[ ( k + 1 ) % 5 ], nx = Y - y, ny = x - X, a = this._v( m, x, y, thick / 2, nx, ny, 0, x + seed, 0, tint, 0, foot ), b = this._v( m, X, Y, thick / 2, nx, ny, 0, X + seed, 0, tint, 0, foot ), c = this._v( m, X, Y, - thick / 2, nx, ny, 0, X + seed, thick, tint, 0, foot ), d = this._v( m, x, y, - thick / 2, nx, ny, 0, x + seed, thick, tint, 0, foot ); this.i.push( a, d, c, a, c, b ); } );

	}

	get empty() { return this.i.length === 0; }
	geometry() {

		const g = new THREE.BufferGeometry(), f = ( n, a, k ) => g.setAttribute( n, new THREE.Float32BufferAttribute( a, k ) );
		f( 'position', this.p, 3 ); f( 'normal', this.n, 3 ); f( 'uv', this.uv, 2 ); f( 'tint', this.tint, 3 ); f( 'kind', this.kind, 2 ); g.setIndex( this.i );
		g.computeBoundingSphere();
		return g;

	}

}
