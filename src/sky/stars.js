// Stars and a moon. They sit behind the clouds, so an overcast night is dark.

import * as THREE from 'three/webgpu';
import { float, vec3, instancedBufferAttribute, positionLocal, uniform, uv, length, smoothstep } from 'three/tsl';

export class Stars {

	constructor( scene, layer ) {

		this.moonDirection = new THREE.Vector3( 0.4, 0.55, 0.5 ).normalize();
		this.amount = uniform( 0 );
		this.group = new THREE.Group();

		// stars: small camera-facing quads on a far sphere, brightness spread like real magnitudes
		const N = 1800, pos = new Float32Array( N * 3 ), mag = new Float32Array( N );
		let s = 12345; const rnd = () => ( s = ( s * 16807 ) % 2147483647 ) / 2147483647;
		for ( let i = 0; i < N; i ++ ) {

			const y = rnd(), a = rnd() * Math.PI * 2, r = Math.sqrt( 1 - y * y );
			pos.set( [ Math.cos( a ) * r * 900, y * 900, Math.sin( a ) * r * 900 ], i * 3 );
			mag[ i ] = 0.15 + rnd() ** 6 * 2.2;

		}
		const m = new THREE.SpriteNodeMaterial( { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending } );
		const bright = instancedBufferAttribute( new THREE.InstancedBufferAttribute( mag, 1 ), 'float' );
		m.positionNode = instancedBufferAttribute( new THREE.InstancedBufferAttribute( pos, 3 ), 'vec3' );
		m.scaleNode = bright.mul( 1.1 ).add( 1.6 );
		m.colorNode = vec3( 0.85, 0.92, 1 ).mul( bright ).mul( smoothstep( 0.5, 0, length( uv().sub( 0.5 ) ) ) ).mul( this.amount ).mul( smoothstep( 0, 160, positionLocal.y.add( 900 ) ) );
		m.fog = false;
		m.depthNode = float( 1 );
		const stars = new THREE.Sprite( m );
		stars.count = N; stars.frustumCulled = false; stars.layers.set( layer );
		const mm = new THREE.SpriteNodeMaterial( { transparent: true, depthWrite: false } );
		const d = length( uv().sub( 0.5 ) ).mul( 2 );
		mm.colorNode = vec3( 1.7, 1.75, 1.8 ).mul( this.amount );
		mm.opacityNode = smoothstep( 0.42, 0.38, d ).add( smoothstep( 1, 0.3, d ).pow( 2 ).mul( 0.12 ) ).mul( this.amount );
		mm.fog = false;
		mm.depthNode = float( 1 );
		this.moon = new THREE.Sprite( mm );
		this.moon.scale.setScalar( 46 );
		this.moon.layers.set( layer );
		this.moon.frustumCulled = false;
		this.group.add( stars, this.moon );
		this.group.visible = false;
		scene.add( this.group );

	}

	update( elevation, azimuth, position ) {

		const amount = this.dark = 1 - THREE.MathUtils.smoothstep( elevation, - 11, - 3 );
		// the moon rides opposite the sun, never straight overhead
		const a = azimuth * Math.PI / 180 + Math.PI * 0.85, e = THREE.MathUtils.clamp( - elevation, 14, 48 ) * Math.PI / 180;
		this.moonDirection.set( Math.sin( a ) * Math.cos( e ), Math.sin( e ), Math.cos( a ) * Math.cos( e ) );
		this.moon.position.copy( this.moonDirection ).multiplyScalar( 890 );
		this.amount.value = amount;
		this.group.visible = amount > 0.01;
		if ( position ) this.group.position.copy( position );

	}

}
