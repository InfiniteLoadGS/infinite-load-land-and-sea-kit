// The terrain mesh: CDLOD (Strugar 2010, "Continuous Distance-Dependent Level of Detail for Rendering Heightmaps").
//
// The CPU walks a quadtree around the camera each frame and picks square tiles whose vertex spacing doubles each time
// the distance doubles, so triangles stay about the same size on screen from your feet to 40 km out. All tiles are
// one instanced draw of a single 16×16 grid.
//
// Geomorphing removes both popping and cracks. As a vertex nears the edge of its level's range, every odd vertex
// slides onto its even neighbour and its height blends to the next level's height there. By the time a tile hands over to
// the coarser one the two are the same shape, so nothing jumps, and neighbouring levels meet exactly.

import * as THREE from 'three/webgpu';
import { Fn, float, int, vec2, vec3, attribute, positionGeometry, uniform, varying, clamp, dot, exp2, floor, fract, max, min, mix, saturate, smoothstep, sqrt } from 'three/tsl';

const GRID = 16; // quads per tile side
const MORPH_START = 0.68; // of a level's range

export class TerrainLOD {

	/**
	 * @param {TerrainClipmap} clip
	 * @param {object} o  stride: clipmap texels per quad (1 or 2); detail: range of a level in quads
	 */
	constructor( clip, { stride = 2, detail = 160, maxTiles = 4096 } = {} ) {

		this.clip = clip;
		this.stride = stride;
		this.s0 = clip.t0 * stride; // vertex spacing of level 0
		// a level may only be used where its data window reaches: range + one coarse tile's diagonal
		this.maxDetail = ( clip.cover / stride ) - GRID * 2 * Math.SQRT2 - 1;
		this.u = { cam: uniform( new THREE.Vector3() ), detail: uniform( Math.min( detail, this.maxDetail ) ), wire: uniform( 0 ) }; // cam: x, height above ground, z

		const g = new THREE.InstancedBufferGeometry();
		const n = GRID + 1, pos = new Float32Array( n * n * 3 ), idx = [];
		for ( let j = 0; j < n; j ++ ) for ( let i = 0; i < n; i ++ ) { pos[ ( j * n + i ) * 3 ] = i; pos[ ( j * n + i ) * 3 + 2 ] = j; }
		for ( let j = 0; j < GRID; j ++ ) for ( let i = 0; i < GRID; i ++ ) {

			const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
			// alternate the diagonal so slopes do not get a grain
			if ( ( i + j ) & 1 ) idx.push( a, c, b, b, c, d ); else idx.push( a, d, b, a, c, d );

		}
		g.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		g.setIndex( idx );
		this.tiles = new Float32Array( maxTiles * 4 );
		this.attr = new THREE.InstancedBufferAttribute( this.tiles, 4 );
		this.attr.setUsage( THREE.DynamicDrawUsage );
		g.setAttribute( 'tile', this.attr );
		g.boundingSphere = new THREE.Sphere( new THREE.Vector3(), Infinity );
		g.instanceCount = 0;
		this.geometry = g;
		this.maxTiles = maxTiles;

		// rivers are drawn with the same grid over the nearby tiles only (river.js)
		const r = this.riverGeometry = new THREE.InstancedBufferGeometry();
		r.setAttribute( 'position', g.attributes.position );
		r.setIndex( idx );
		this.riverTiles = new Float32Array( maxTiles * 2 );
		this.riverAttr = new THREE.InstancedBufferAttribute( this.riverTiles, 4 );
		this.riverAttr.setUsage( THREE.DynamicDrawUsage );
		r.setAttribute( 'tile', this.riverAttr );
		r.boundingSphere = g.boundingSphere;
		r.instanceCount = 0;
		this.riverRange = 900;
		this.frustum = new THREE.Frustum();
		this.box = new THREE.Box3();
		this.m4 = new THREE.Matrix4();
		this.minY = - 200; this.maxY = 2000;
		this._visit = this._visit.bind( this );

	}

	// ------------------------------------------------------------ vertex stage

	// `rise( xz, level )` lifts a vertex above the ground: that is how rivers get their surface
	createPositionNode( rise = null ) {

		const { clip, stride, s0, u } = this, L = clip.L;
		const tile = attribute( 'tile', 'vec4' ); // origin x, z, level
		return Fn( () => {

			const l = tile.z.toVar(), s = exp2( l ).mul( s0 ).toVar(), ij = positionGeometry.xz;
			const fine = tile.xy.add( ij.mul( s ) ).toVar();
			const alpha = this.morph( fine, l ).toVar();
			const odd = fract( ij.mul( 0.5 ) ).mul( 2 ); // 1 for odd vertices
			const coarse = fine.sub( odd.mul( s ) ).toVar();
			const l1 = min( l.add( 1 ), L - 1 ).toVar();
			const read = ( xz, lv ) => { const t = exp2( lv ).mul( clip.t0 ), q = floor( xz.div( t ).add( 0.5 ) ); const y = clip.heights.element( clip.index( int( lv ), int( q.x ), int( q.y ) ) ); return rise ? y.add( rise( q.mul( t ), lv ) ) : y; };
			const h = mix( read( fine, l ), read( coarse, l1 ), alpha );
			const xz = mix( fine, coarse, alpha );
			return vec3( xz.x, h, xz.y );

		} )();

	}

	// 0 = this level's own shape, 1 = identical to the next coarser level
	morph( xz, level ) {

		const { u, s0, clip } = this;
		const d = vec3( xz.x.sub( u.cam.x ), u.cam.y, xz.y.sub( u.cam.z ) );
		const range = exp2( level ).mul( s0 ).mul( u.detail );
		const byDistance = sqrt( dot( d, d ) ).div( range ).sub( MORPH_START ).div( 1 - MORPH_START - 0.01 );
		const byStreaming = clip.u.floorLevel.sub( level ); // while a finer level is still being generated
		return saturate( max( byDistance, byStreaming ) );

	}

	// ------------------------------------------------------------ tile selection (CPU)

	update( camera, groundHeight ) {

		const { clip, u } = this, L = clip.L;
		const alt = Math.max( 0, camera.position.y - groundHeight );
		u.cam.value.set( camera.position.x, alt, camera.position.z );
		this.cx = camera.position.x; this.cz = camera.position.z; this.alt2 = alt * alt;
		this.minLevel = Math.floor( clip.u.floorLevel.value );
		this.m4.multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
		this.frustum.setFromProjectionMatrix( this.m4, camera.coordinateSystem, camera.reversedDepth );
		// the planar reflection sees the same tiles from under the water, so bounds are made symmetric about the sea
		const top = Math.max( this.maxY, - this.minY ) + 20;
		this.y0 = - top; this.y1 = top;
		this.count = this.riverCount = 0;
		const T = GRID * this.s0 * 2 ** L; // the top level covers squares of this size
		const reach = u.detail.value * this.s0 * 2 ** ( L - 1 );
		const i0 = Math.floor( ( this.cx - reach ) / T ), i1 = Math.floor( ( this.cx + reach ) / T ), j0 = Math.floor( ( this.cz - reach ) / T ), j1 = Math.floor( ( this.cz + reach ) / T );
		for ( let j = j0; j <= j1; j ++ ) for ( let i = i0; i <= i1; i ++ ) this._visit( i * T, j * T, T, L - 1 );
		this.geometry.instanceCount = this.count;
		this.attr.clearUpdateRanges();
		this.attr.addUpdateRange( 0, this.count * 4 );
		this.attr.needsUpdate = true;
		this.riverGeometry.instanceCount = this.riverCount;
		this.riverAttr.clearUpdateRanges();
		this.riverAttr.addUpdateRange( 0, Math.max( this.riverCount, 1 ) * 4 );
		this.riverAttr.needsUpdate = true;

	}

	// A square that is drawn at `level`, split into quarters; quarters close enough go one level finer.
	_visit( x, z, size, level ) {

		this.box.min.set( x, this.y0, z ); this.box.max.set( x + size, this.y1, z + size );
		if ( ! this.frustum.intersectsBox( this.box ) ) return;
		const h = size / 2, r = this.u.detail.value * this.s0 * 2 ** ( level - 1 );
		for ( let q = 0; q < 4; q ++ ) {

			const qx = x + ( q & 1 ) * h, qz = z + ( q >> 1 ) * h;
			const dx = Math.max( qx - this.cx, 0, this.cx - qx - h ), dz = Math.max( qz - this.cz, 0, this.cz - qz - h );
			if ( level > this.minLevel && dx * dx + dz * dz + this.alt2 < r * r ) this._visit( qx, qz, h, level - 1 );
			else if ( this.count < this.maxTiles ) {

				this.box.min.set( qx, this.y0, qz ); this.box.max.set( qx + h, this.y1, qz + h );
				if ( ! this.frustum.intersectsBox( this.box ) ) continue;
				this.tiles.set( [ qx, qz, level, 0 ], this.count * 4 );
				this.count ++;
				if ( dx * dx + dz * dz + this.alt2 < this.riverRange ** 2 && this.riverCount < this.maxTiles / 2 ) this.riverTiles.set( [ qx, qz, level, 0 ], this.riverCount ++ * 4 );

			}

		}

	}

}
