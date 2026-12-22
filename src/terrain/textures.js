// Loads the photo textures (Poly Haven, CC0) into two array textures with one layer per material.
//
//   albedo  rgb = colour relative to the layer's own average (so a preset can tint any rock any colour), a = height
//   normal  rg  = tangent-space normal
//
// If a file is missing the layer becomes flat, and the terrain still renders in its palette colours.

import * as THREE from 'three/webgpu';

export const LAYERS = [ 'sand', 'grass', 'soil', 'rock', 'strata', 'scree', 'snow', 'pebbles' ];
export const TILE = [ 4.5, 3.2, 3.4, 8, 11, 3.6, 7, 2.4 ]; // metres covered by one repeat, near the camera

async function pixels( url, size ) {

	const res = await fetch( url );
	if ( ! res.ok ) throw new Error( url );
	const bmp = await createImageBitmap( await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none', resizeWidth: size, resizeHeight: size, resizeQuality: 'high' } );
	const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas( size, size ) : Object.assign( document.createElement( 'canvas' ), { width: size, height: size } );
	const g = c.getContext( '2d', { willReadFrequently: true } );
	g.drawImage( bmp, 0, 0 );
	bmp.close();
	return g.getImageData( 0, 0, size, size ).data;

}

// a strip of square tiles side by side, as an array texture with one repeating layer per tile (bark)
export async function loadStrip( url, layers, srgb = false ) {

	const bmp = await createImageBitmap( await ( await fetch( url ) ).blob(), { colorSpaceConversion: 'none' } ), S = bmp.height;
	const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas( S, S ) : Object.assign( document.createElement( 'canvas' ), { width: S, height: S } );
	const g = c.getContext( '2d', { willReadFrequently: true } ), data = new Uint8Array( S * S * 4 * layers );
	for ( let i = 0; i < layers; i ++ ) { g.drawImage( bmp, - i * S, 0 ); data.set( g.getImageData( 0, 0, S, S ).data, i * S * S * 4 ); }
	bmp.close();
	const t = new THREE.DataArrayTexture( data, S, S, layers );
	t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
	t.wrapS = t.wrapT = THREE.RepeatWrapping;
	t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
	t.generateMipmaps = true; t.anisotropy = 4; t.needsUpdate = true;
	return t;

}

export async function loadTerrainTextures( renderer, size = 1024, onStatus = () => {} ) {

	onStatus( 'Loading ground textures…' );
	const n = LAYERS.length, px = size * size, A = new Uint8Array( px * 4 * n ), B = new Uint8Array( px * 4 * n );
	const toLin = Float32Array.from( { length: 256 }, ( _, i ) => ( i / 255 ) ** 2.2 );
	const base = new URL( '../../assets/terrain/', import.meta.url ).href;
	await Promise.all( LAYERS.map( async ( name, l ) => {

		const o = l * px * 4;
		try {

			const [ d, nh ] = await Promise.all( [ pixels( `${ base }${ name }_albedo.jpg`, size ), pixels( `${ base }${ name }_nh.jpg`, size ) ] );
			for ( let ch = 0; ch < 3; ch ++ ) {

				let mean = 0;
				for ( let i = ch; i < px * 4; i += 4 ) mean += toLin[ d[ i ] ];
				mean /= px;
				// stored as ½·relative^(1/2.2): 0.5 is "average", and there is room for highlights 4.6× brighter
				const lut = Uint8Array.from( { length: 256 }, ( _, i ) => Math.min( 255, 127.5 * ( toLin[ i ] / mean ) ** ( 1 / 2.2 ) ) );
				for ( let i = 0; i < px; i ++ ) A[ o + i * 4 + ch ] = lut[ d[ i * 4 + ch ] ];

			}
			for ( let i = 0; i < px; i ++ ) { A[ o + i * 4 + 3 ] = nh[ i * 4 + 2 ]; B[ o + i * 4 ] = nh[ i * 4 ]; B[ o + i * 4 + 1 ] = nh[ i * 4 + 1 ]; B[ o + i * 4 + 2 ] = 255; B[ o + i * 4 + 3 ] = 255; }

		} catch ( e ) {

			console.warn( 'Terrain texture missing, using a flat layer:', name, e.message );
			A.fill( 127, o, o + px * 4 ); B.fill( 128, o, o + px * 4 );

		}

	} ) );
	const make = ( data, label ) => {

		const t = new THREE.DataArrayTexture( data, size, size, n );
		t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
		t.wrapS = t.wrapT = THREE.RepeatWrapping;
		t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
		t.generateMipmaps = true;
		t.anisotropy = 8;
		t.name = label;
		t.needsUpdate = true;
		return t;

	};
	return { albedo: make( A, 'terrain.albedo' ), normal: make( B, 'terrain.normal' ) };

}
