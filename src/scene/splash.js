// Spray thrown up by the boat, drawn as one instanced sprite batch.
//
// What makes spray read as water rather than smoke:
//   • each sprite is a clump of droplets or a torn wisp (a small procedural atlas), not a round puff;
//   • sprites stretch and turn along their on-screen velocity, so a throw reads as a sheet with direction;
//   • they break up instead of fading: the visible part of the texture shrinks towards its densest specks;
//   • they are lit by the same sky and sun as the foam, with extra light when seen against the sun;
//   • they fall ballistically and vanish where they land.

import * as THREE from 'three/webgpu';
import { instancedBufferAttribute, uv, vec2, vec3, vec4, float, texture, smoothstep, saturate, length, atan, select, pow, dot, normalize, mix,
	cameraViewMatrix, cameraPosition, pmremTexture } from 'three/tsl';

export const CLUMP = 0, WISP = 1, MIST = 2;

// three 256 px cells side by side: droplet clump, streaky wisp, soft mist. Brightness = how long a spot survives break-up.
function sprayAtlas() {

	const S = 256, c = document.createElement( 'canvas' );
	c.width = S * 3; c.height = S;
	const g = c.getContext( '2d' );
	g.fillStyle = '#000'; g.fillRect( 0, 0, S * 3, S );
	g.globalCompositeOperation = 'lighter';
	let s = 91;
	const rnd = () => { s = ( Math.imul( s, 1664525 ) + 1013904223 ) >>> 0; return s / 4294967296; };
	const gauss = () => ( rnd() + rnd() + rnd() - 1.5 ) / 1.5; // -1..1, centre-heavy
	const dot2 = ( x, y, rx, ry, a ) => {

		g.save(); g.translate( x, y ); g.scale( rx, ry );
		const gr = g.createRadialGradient( 0, 0, 0, 0, 0, 1 );
		gr.addColorStop( 0, `rgba(255,255,255,${ a })` ); gr.addColorStop( 0.5, `rgba(255,255,255,${ a * 0.55 })` ); gr.addColorStop( 1, 'rgba(255,255,255,0)' );
		g.fillStyle = gr; g.beginPath(); g.arc( 0, 0, 1, 0, 7 ); g.fill(); g.restore();

	};
	for ( let i = 0; i < 230; i ++ ) dot2( S * 0.5 + gauss() * S * 0.42, S * 0.5 + gauss() * S * 0.36, 2 + rnd() * rnd() * 11, 2 + rnd() * rnd() * 8, 0.35 + rnd() * 0.6 );
	for ( let i = 0; i < 70; i ++ ) { const y = gauss(); dot2( S * 1.5 + gauss() * S * 0.2, S * 0.5 + y * S * 0.38, 14 + rnd() * 50 * ( 1 - Math.abs( y ) ), 1.5 + rnd() * 5, 0.25 + rnd() * 0.4 ); }
	for ( let i = 0; i < 60; i ++ ) dot2( S * 1.5 + gauss() * S * 0.42, S * 0.5 + gauss() * S * 0.38, 2 + rnd() * 4, 1.5 + rnd() * 3, 0.6 );
	for ( let i = 0; i < 90; i ++ ) { const r = 14 + rnd() * 34; dot2( S * 2.5 + gauss() * S * 0.32, S * 0.5 + gauss() * S * 0.32, r, r, 0.07 + rnd() * 0.07 ); }
	const t = new THREE.CanvasTexture( c );
	t.generateMipmaps = true;
	t.minFilter = THREE.LinearMipmapLinearFilter;
	return t;

}

export class Spray {

	/**
	 * @param {object} water      water uniforms (sun direction, colour, intensity)
	 * @param {THREE.Texture} env PMREM of the sky
	 */
	constructor( scene, water, env, max = 1600 ) {

		this.max = max;
		this.a = new Float32Array( max * 4 ); // x, y, z, size
		this.b = new Float32Array( max * 4 ); // velocity, stretch (seconds of motion)
		this.c = new Float32Array( max * 4 ); // opacity now, break-up 0..1, atlas cell, spin
		this.d = new Float32Array( max * 4 ); // age, lifetime, base opacity, growth per second
		this.alive = 0;
		this.surface = null; // optional ( x, z ) => water height near the boat
		const attr = ( arr ) => new THREE.InstancedBufferAttribute( arr, 4 ).setUsage( THREE.DynamicDrawUsage );
		this.attrs = [ attr( this.a ), attr( this.b ), attr( this.c ) ];

		const m = new THREE.SpriteNodeMaterial( { transparent: true, depthWrite: false } );
		const A = instancedBufferAttribute( this.attrs[ 0 ] ), B = instancedBufferAttribute( this.attrs[ 1 ] ), C = instancedBufferAttribute( this.attrs[ 2 ] );
		m.positionNode = A.xyz;
		const vv = cameraViewMatrix.mul( vec4( B.xyz, 0 ) ).xy; // velocity on screen
		m.scaleNode = vec2( A.w.add( length( vv ).mul( B.w ) ), A.w );
		m.rotationNode = select( B.w.greaterThan( 0 ), atan( vv.y, vv.x.add( 1e-5 ) ), C.w );

		const tex = texture( sprayAtlas(), vec2( uv().x.add( C.z ).div( 3 ), uv().y ) ).r;
		const cut = C.y.mul( 0.75 );
		m.opacityNode = smoothstep( cut, cut.add( 0.3 ), tex ).mul( C.x );

		const V = normalize( cameraPosition.sub( A.xyz ) ), L = water.sunDirection;
		const sunLight = vec3( water.sunColor ).mul( water.sunIntensity );
		const sky = pmremTexture( env, vec3( 0, 1, 0 ), float( 1 ) ).rgb;
		const through = pow( saturate( dot( V.negate(), L ) ), 6 ).mul( 0.12 ); // back-lit droplets glow
		m.colorNode = vec3( 0.93, 0.97, 1 ).mul( sky.mul( 0.9 ).add( sunLight.mul( saturate( L.y ).mul( 0.5 ).add( 0.3 ).mul( 0.12 ).add( through ) ) ) );

		this.sprite = new THREE.Sprite( m );
		this.sprite.count = 0;
		this.sprite.visible = false;
		this.sprite.frustumCulled = false;
		this.sprite.renderOrder = 20; // after the water
		this.sprite.name = 'Spray';
		scene.add( this.sprite );

	}

	emit( x, y, z, vx, vy, vz, { size = 0.2, life = 0.8, alpha = 1, cell = CLUMP, stretch = 0.03, grow = 0.6 } = {} ) {

		if ( this.alive >= this.max ) return;
		const i = 4 * this.alive ++;
		this.a[ i ] = x; this.a[ i + 1 ] = y; this.a[ i + 2 ] = z; this.a[ i + 3 ] = size;
		this.b[ i ] = vx; this.b[ i + 1 ] = vy; this.b[ i + 2 ] = vz; this.b[ i + 3 ] = stretch;
		this.c[ i ] = 0; this.c[ i + 1 ] = 0; this.c[ i + 2 ] = cell; this.c[ i + 3 ] = Math.random() * 6.283;
		this.d[ i ] = 0; this.d[ i + 1 ] = life; this.d[ i + 2 ] = alpha; this.d[ i + 3 ] = grow;

	}

	update( dt, windX = 0, windZ = 0 ) {

		const { a, b, c, d } = this;
		let n = this.alive;
		for ( let j = 0; j < n; j ++ ) {

			const i = j * 4;
			d[ i ] += dt;
			const mist = c[ i + 2 ] === MIST;
			const t = d[ i ] / d[ i + 1 ];
			const landed = b[ i + 1 ] < 0 && this.surface && a[ i + 1 ] < this.surface( a[ i ], a[ i + 2 ] ) - 0.05;
			if ( t >= 1 || landed ) {

				// swap with the last live particle
				n --;
				for ( const arr of [ a, b, c, d ] ) arr.copyWithin( i, n * 4, n * 4 + 4 );
				j --;
				continue;

			}
			// air drag relative to the wind: mist is carried off, heavy clumps hardly notice
			const k = 1 - Math.exp( - ( mist ? 2.6 : 0.7 ) * dt );
			b[ i ] += ( windX - b[ i ] ) * k;
			b[ i + 2 ] += ( windZ - b[ i + 2 ] ) * k;
			b[ i + 1 ] += - b[ i + 1 ] * k - 9.81 * ( mist ? 0.22 : 1 ) * dt;
			a[ i ] += b[ i ] * dt; a[ i + 1 ] += b[ i + 1 ] * dt; a[ i + 2 ] += b[ i + 2 ] * dt;
			a[ i + 3 ] += d[ i + 3 ] * dt;
			c[ i ] = d[ i + 2 ] * Math.min( 1, d[ i ] * 25 ) * Math.min( 1, ( 1 - t ) * 4 );
			c[ i + 1 ] = t;

		}
		this.alive = n;
		this.sprite.count = n;
		this.sprite.visible = n > 0;
		for ( const at of this.attrs ) at.needsUpdate = true;

	}

}
