// The lighthouse, and the island with its seabed (bathymetry + caustics).

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, uniform, positionWorld, normalWorld, time, mix, smoothstep, saturate, pow, exp, min, max,
	mx_worley_noise_float, mx_noise_float, select } from 'three/tsl';


// ------------------------------------------------------------ bathymetry
// Seabed height in metres (negative = below sea level). An island with a beach, a shelf around
// it and open deep water beyond. The same function builds the mesh and the height map the water reads.

function hash2( x, z ) {

	const s = Math.sin( x * 127.1 + z * 311.7 ) * 43758.5453;
	return s - Math.floor( s );

}
function valueNoise( x, z ) {

	const ix = Math.floor( x ), iz = Math.floor( z );
	const fx = x - ix, fz = z - iz;
	const sx = fx * fx * ( 3 - 2 * fx ), sz = fz * fz * ( 3 - 2 * fz );
	const a = hash2( ix, iz ), b = hash2( ix + 1, iz ), c = hash2( ix, iz + 1 ), d = hash2( ix + 1, iz + 1 );
	return ( a + ( b - a ) * sx + ( c - a ) * sz + ( a - b - c + d ) * sx * sz ) * 2 - 1;

}
function fbm( x, z, octaves = 4 ) {

	let s = 0, a = 0.5, f = 1;
	for ( let i = 0; i < octaves; i ++ ) {

		s += a * valueNoise( x * f, z * f );
		f *= 2.03; a *= 0.5;

	}
	return s;

}

export const ISLAND = new THREE.Vector2( 380, - 420 );

export function seabedHeight( x, z ) {

	const dx = x - ISLAND.x, dz = z - ISLAND.y;
	// stretch the island along one axis and wobble its outline so it is not a dome
	const ang = Math.atan2( dz, dx );
	const wobble = 1 + 0.22 * fbm( Math.cos( ang ) * 1.6 + 7, Math.sin( ang ) * 1.6 - 3, 3 );
	const d = Math.hypot( dx * 0.85, dz * 1.15 ) / wobble;
	let h = - 62 + 34 * Math.exp( - ( ( d / 620 ) ** 2 ) ) + 58 * Math.exp( - ( ( d / 230 ) ** 2 ) );
	h += fbm( x * 0.004, z * 0.004 ) * 6; // large undulations of the seabed
	h += fbm( x * 0.035, z * 0.035, 3 ) * 1.1; // rocks and ridges
	if ( h > 0 ) {

		// above water: ridged hills and a cliff edge, more relief the higher you go
		const ridge = 1 - Math.abs( fbm( x * 0.012 + 3.1, z * 0.012 - 1.7, 4 ) );
		h += h * 0.55 * ( ridge * ridge - 0.35 ) + fbm( x * 0.06, z * 0.06, 2 ) * Math.min( h, 6 ) * 0.25;

	}
	// a wide sandy beach and shallow lagoon on the side facing the start position
	const beach = Math.exp( - ( ( ( x - 205 ) / 150 ) ** 2 + ( ( z + 300 ) / 120 ) ** 2 ) );
	h = h * ( 1 - 0.55 * beach ) + ( - 1.5 ) * 0.55 * beach;
	return h;

}

export function createBathymetry( size = 2400, resolution = 512 ) {

	const center = new THREE.Vector2( ISLAND.x - 150, ISLAND.y + 150 );
	const data = new Uint16Array( resolution * resolution );
	for ( let j = 0; j < resolution; j ++ ) for ( let i = 0; i < resolution; i ++ ) {

		const x = center.x + ( ( i + 0.5 ) / resolution - 0.5 ) * size;
		const z = center.y + ( ( j + 0.5 ) / resolution - 0.5 ) * size;
		// fade to deep water at the border, so clamped samples outside read as open ocean
		const edge = Math.min( i, j, resolution - 1 - i, resolution - 1 - j ) / ( resolution * 0.06 );
		const h = THREE.MathUtils.lerp( - 200, seabedHeight( x, z ), Math.min( edge, 1 ) );
		data[ j * resolution + i ] = THREE.DataUtils.toHalfFloat( h );

	}
	const texture = new THREE.DataTexture( data, resolution, resolution, THREE.RedFormat, THREE.HalfFloatType );
	texture.magFilter = texture.minFilter = THREE.LinearFilter;
	texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
	texture.needsUpdate = true;
	return { texture, size, center };

}

// ------------------------------------------------------------ island + seabed mesh

export function createSeabed( bathymetry, waterUniforms ) {

	const { size, center } = bathymetry;
	const seg = 288;
	const g = new THREE.PlaneGeometry( size, size, seg, seg );
	g.rotateX( - Math.PI / 2 );
	const p = g.attributes.position;
	for ( let i = 0; i < p.count; i ++ ) {

		const x = p.getX( i ) + center.x, z = p.getZ( i ) + center.y;
		p.setXYZ( i, x, seabedHeight( x, z ), z );

	}
	g.computeVertexNormals();
	g.computeBoundingSphere();

	const m = new THREE.MeshStandardNodeMaterial( { roughness: 0.95, metalness: 0 } );
	const y = positionWorld.y;
	const slope = saturate( normalWorld.y );
	const n = mx_noise_float( positionWorld.xz.mul( 0.15 ) ).mul( 0.5 ).add( 0.5 );
	const sandDry = vec3( 0.78, 0.71, 0.55 );
	const sandWet = vec3( 0.52, 0.46, 0.34 );
	const n2 = mx_noise_float( positionWorld.xz.mul( 0.9 ) ).mul( 0.5 ).add( 0.5 );
	const grass = mix( vec3( 0.11, 0.2, 0.06 ), vec3( 0.27, 0.33, 0.12 ), n.mul( 0.7 ).add( n2.mul( 0.3 ) ) );
	const rock = mix( vec3( 0.28, 0.26, 0.24 ), vec3( 0.47, 0.44, 0.4 ), n2 );
	const seaFloor = mix( vec3( 0.42, 0.4, 0.33 ), vec3( 0.3, 0.33, 0.27 ), n );
	let albedo = mix( seaFloor, sandWet, smoothstep( - 6, - 1, y ) );
	albedo = mix( albedo, sandDry, smoothstep( 0.3, 1.2, y ) );
	albedo = mix( albedo, grass, smoothstep( 2.2, 4.5, y.add( n.mul( 2.5 ) ) ) );
	albedo = mix( albedo, rock, smoothstep( 0.82, 0.62, slope.add( n2.mul( 0.08 ) ) ) );
	m.colorNode = albedo;

	// Caustics: light focused by the waves above dances on the seabed. Approximated with two
	// layers of animated Worley noise (bright along cell borders), dimmer with depth.
	const caustics = uniform( 1 );
	const cp = positionWorld.xz.mul( 0.28 );
	const c1 = mx_worley_noise_float( vec3( cp, time.mul( 0.32 ) ) );
	const c2 = mx_worley_noise_float( vec3( cp.mul( 1.37 ).add( 11.3 ), time.mul( 0.41 ).add( 3 ) ) );
	const pattern = pow( min( c1, c2 ).mul( 1.6 ), 5 );
	const depth = y.negate().max( 0 );
	const sun = waterUniforms.sunDirection;
	const causticLight = vec3( waterUniforms.sunColor ).mul( waterUniforms.sunIntensity ).mul( pattern ).mul( exp( depth.mul( - 0.09 ) ) )
		.mul( smoothstep( 0.05, - 0.4, y ) ).mul( saturate( sun.y.mul( 3 ) ) ).mul( saturate( normalWorld.y ) ).mul( caustics ).mul( 0.07 );
	m.emissiveNode = albedo.mul( causticLight );

	const mesh = new THREE.Mesh( g, m );
	mesh.name = 'Seabed';
	mesh.receiveShadow = true;
	return { mesh, caustics };

}

export function createLighthouse() {

	const group = new THREE.Group();
	const white = new THREE.MeshStandardNodeMaterial( { color: 0xf2efe8, roughness: 0.6 } );
	const red = new THREE.MeshStandardNodeMaterial( { color: 0xb3261e, roughness: 0.55 } );
	const dark = new THREE.MeshStandardNodeMaterial( { color: 0x2a2f33, roughness: 0.5, metalness: 0.4 } );
	const H = 22;
	for ( let i = 0; i < 5; i ++ ) {

		const h = H / 5;
		const r0 = 3.2 - i * 0.28, r1 = 3.2 - ( i + 1 ) * 0.28;
		const seg = new THREE.Mesh( new THREE.CylinderGeometry( r1, r0, h, 28 ), i % 2 ? red : white );
		seg.position.y = h * ( i + 0.5 );
		group.add( seg );

	}
	const gallery = new THREE.Mesh( new THREE.CylinderGeometry( 2.6, 2.6, 0.4, 28 ), dark );
	gallery.position.y = H + 0.2;
	const lamp = new THREE.Mesh( new THREE.CylinderGeometry( 1.4, 1.4, 2.2, 20 ), new THREE.MeshStandardNodeMaterial( { color: 0x222222, emissive: 0xfff1b0, emissiveIntensity: 2.5 } ) );
	lamp.position.y = H + 1.5;
	const roof = new THREE.Mesh( new THREE.ConeGeometry( 2, 2, 20 ), red );
	roof.position.y = H + 3.6;
	group.add( gallery, lamp, roof );
	group.traverse( ( o ) => o.castShadow = o.receiveShadow = true );
	return group;

}
