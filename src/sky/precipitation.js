// Falling rain and snow, splashes, and lightning.
//
// Drops are stateless: each one's place is a function of its number and the time, wrapped into a box that travels with the camera,
// so nothing is simulated or stored. A drop is hidden when it is
//   • under the ground, or
//   • under a tree: `canopy( xz )` returns how much of the sky the leaves cover there and how high they start. Only a few drips get through
// Splashes land on the ground around you, and thin out under the same leaves.

import * as THREE from 'three/webgpu';
import { Fn, float, int, uint, vec2, vec3, vec4, uniform, instanceIndex, positionGeometry, cameraPosition, cameraViewMatrix, varying, uv, hash, cos, sin, cross, dot, floor, fract, length, max, min, mix, normalize, saturate, select, smoothstep, abs, exp } from 'three/tsl';

const COUNT = { low: { rain: 3000, snow: 3500, splash: 350 }, medium: { rain: 7000, snow: 8000, splash: 800 }, high: { rain: 14000, snow: 15000, splash: 1600 } };

export class Precipitation {

	/** ground: { height( xz ), canopy( xz ) → vec2( cover 0..1, height above which leaves begin ) }, both optional TSL functions */
	constructor( { atmosphere, clouds, ground = {}, quality = 'high' } ) {

		const N = COUNT[ quality ], u = this.u = { rain: uniform( 0 ), snow: uniform( 0 ), time: uniform( 0 ), wind: uniform( new THREE.Vector2() ), size: uniform( 1 ), flash: uniform( 0 ) };
		this.group = new THREE.Group(); this.group.name = 'Precipitation';
		const cover = ( p ) => { // 1 = open sky above

			const g = ground.height ? ground.height( p.xz ).toVar() : float( - 1e4 ), open = p.y.greaterThan( max( g, 0 ) );
			if ( ! ground.canopy ) return select( open, 1, 0 );
			const c = ground.canopy( p.xz ).toVar(), leak = hash( instanceIndex.add( uint( 977 ) ) ).lessThan( c.x.mul( 0.9 ).oneMinus() );
			return select( open.and( p.y.greaterThan( c.y ).or( leak ) ), 1, 0 );

		};
		const skyLight = varying( atmosphere.sky( vec3( 0.3, 0.8, 0.3 ) ).add( vec3( clouds.u.night ) ).add( vec3( clouds.u.light ).mul( 0.05 ) ), 'vPrecL' );
		const mesh = ( name, geometry, count, material ) => { geometry.instanceCount = count; const m = new THREE.Mesh( geometry, material ); m.name = name; m.frustumCulled = false; m.renderOrder = 20; m.visible = false; this.group.add( m ); return m; };
		const quad = () => { const g = new THREE.InstancedBufferGeometry().copy( new THREE.PlaneGeometry( 1, 1 ) ); g.boundingSphere = new THREE.Sphere( new THREE.Vector3(), Infinity ); return g; };
		const rnd = ( k ) => hash( instanceIndex.mul( uint( 7 ) ).add( uint( k ) ) );
		const mat = () => { const m = new THREE.MeshBasicNodeMaterial( { transparent: true, depthWrite: true, alphaTest: 0.03, side: THREE.DoubleSide } ); return m; }; // depth, so the clouds in the post pass know the drop is in front of them
		// a point falling through a box around the camera
		const place = ( box, vel ) => { const q = vec3( rnd( 1 ), rnd( 2 ), rnd( 3 ) ).mul( box ).add( vel.mul( u.time ) ).sub( cameraPosition ); return cameraPosition.add( fract( q.div( box ) ).sub( 0.5 ).mul( box ) ); };

		{ // rain: streaks along the direction of fall, as long as a camera would smear them

			const m = mat(), box = vec3( 36, 22, 36 ), speed = rnd( 4 ).mul( 2.5 ).add( 8 );
			const vel = vec3( u.wind.x.mul( 0.55 ), speed.negate(), u.wind.y.mul( 0.55 ) ), p = place( box, vec3( u.wind.x.mul( 0.55 ), - 9.25, u.wind.y.mul( 0.55 ) ) ).toVar();
			const along = normalize( vel ), view = p.sub( cameraPosition ).toVar(), side = normalize( cross( along, view ) ), d = length( view ).toVar();
			const on = cover( p ).mul( select( rnd( 5 ).lessThan( u.rain ), 1, 0 ) ).toVar();
			const wide = max( float( 0.0035 ), d.mul( 0.0011 ) ); // never thinner than a pixel; far ones fade instead
			m.positionNode = p.add( side.mul( positionGeometry.x.mul( wide ).mul( 2 ) ).mul( on ) ).add( along.mul( positionGeometry.y.mul( 0.34 ).mul( u.size ) ).mul( on ) );
			const vA = varying( smoothstep( 18, 9, d ).mul( smoothstep( 1, 3, d ) ).mul( float( 0.0035 ).div( wide ).mul( 0.55 ).add( 0.3 ) ).mul( on ), 'vRainA' );
			m.colorNode = skyLight.mul( 1.5 ).add( vec3( u.flash ) );
			m.opacityNode = vA.mul( smoothstep( 0.5, 0.1, abs( uv().x.sub( 0.5 ) ) ) ).mul( smoothstep( 0, 0.3, uv().y ) ).mul( smoothstep( 1, 0.6, uv().y ) ).mul( 0.32 );
			this.rain = mesh( 'Rain', quad(), N.rain, m );

		}
		{ // snow: slow flakes that swing from side to side

			const m = mat(), box = vec3( 26, 16, 26 ), ph = rnd( 6 ).mul( 6.283 ), t = u.time;
			const p0 = place( box, vec3( u.wind.x.mul( 0.5 ), - 1.25, u.wind.y.mul( 0.5 ) ) );
			const p = p0.add( vec3( sin( t.mul( 1.3 ).add( ph ) ), sin( t.mul( 2.1 ).add( ph.mul( 3 ) ) ).mul( 0.3 ), cos( t.mul( 1.1 ).add( ph.mul( 1.7 ) ) ) ).mul( rnd( 7 ).mul( 0.35 ).add( 0.1 ) ) ).toVar();
			const d = length( p.sub( cameraPosition ) ).toVar(), on = cover( p ).mul( select( rnd( 5 ).lessThan( u.snow ), 1, 0 ) ), s = rnd( 8 ).mul( 0.018 ).add( 0.012 ).max( d.mul( 0.0016 ) ).mul( u.size ).mul( on );
			const V = cameraViewMatrix, right = vec3( V.element( 0 ).x, V.element( 1 ).x, V.element( 2 ).x ), up = vec3( V.element( 0 ).y, V.element( 1 ).y, V.element( 2 ).y );
			m.positionNode = p.add( right.mul( positionGeometry.x.mul( s ) ) ).add( up.mul( positionGeometry.y.mul( s ) ) );
			m.colorNode = skyLight.mul( 1.7 );
			m.opacityNode = smoothstep( 0.5, 0.15, length( uv().sub( 0.5 ) ) ).mul( varying( smoothstep( 13, 8, d ).mul( smoothstep( 0.25, 0.9, d ) ).mul( 0.9 ), 'vSnowA' ) );
			this.snow = mesh( 'Snow', quad(), N.snow, m );

		}
		if ( ground.height ) { // splashes: a little crown and a ring where drops land, each living a quarter of a second

			const m = mat(), life = u.time.mul( 3.6 ).add( rnd( 9 ).mul( 17 ) ), age = fract( life ).toVar(), n = uint( floor( life ).mod( 4096 ) );
			const r = ( k ) => hash( instanceIndex.mul( uint( 13 ) ).add( n.mul( uint( 7919 ) ) ).add( uint( k ) ) );
			const cell = vec2( r( 1 ), r( 2 ) ).sub( 0.5 ).mul( 22 ), xz = cameraPosition.xz.add( cell ).toVar();
			// fixed to the ground: snap to a fine grid in the world so splashes do not slide with the camera
			const g = floor( xz.mul( 9 ) ).div( 9 ).toVar(), y = ground.height( g ).toVar(), p = vec3( g.x, y.add( ground.surface ? ground.surface( g ).max( 0 ) : 0 ).add( 0.012 ), g.y ).toVar();
			const c = ground.canopy ? ground.canopy( g ).x.mul( 0.88 ).oneMinus() : float( 1 );
			const on = select( r( 3 ).lessThan( u.rain.mul( c ) ), 1, 0 ).mul( select( y.greaterThan( 0.05 ), 1, 0 ) );
			const flat = instanceIndex.mod( uint( 2 ) ).equal( uint( 0 ) ), s = age.mul( 0.085 ).add( 0.02 ).mul( on );
			const V = cameraViewMatrix, right = vec3( V.element( 0 ).x, V.element( 1 ).x, V.element( 2 ).x );
			m.positionNode = p.add( select( flat, vec3( positionGeometry.x, 0, positionGeometry.y ).mul( s ).mul( 1.6 ), right.mul( positionGeometry.x.mul( s ) ).add( vec3( 0, positionGeometry.y.add( 0.5 ).mul( s ).mul( age.oneMinus().mul( 1.5 ).add( 0.2 ) ), 0 ) ) ) );
			const q = length( uv().sub( 0.5 ) ).mul( 2 ), ring = smoothstep( 0.2, 0.05, abs( q.sub( 0.78 ) ) ), crown = smoothstep( 1, 0.2, q ).mul( 0.6 );
			m.colorNode = skyLight.mul( 1.6 );
			m.opacityNode = mix( crown, ring, varying( select( flat, 1, 0 ), 'vSpF' ) ).mul( varying( age.oneMinus().mul( 0.5 ), 'vSpA' ) );
			this.splash = mesh( 'Splashes', quad(), N.splash, m );

		}

	}

	update( dt, falling, windX, windZ ) {

		const u = this.u;
		u.time.value = ( u.time.value + dt ) % 3600; u.wind.value.set( windX, windZ );
		u.rain.value = Math.sqrt( falling.rain ); u.snow.value = Math.sqrt( falling.snow );
		this.rain.visible = falling.rain > 0.02; this.snow.visible = falling.snow > 0.02;
		if ( this.splash ) this.splash.visible = falling.rain > 0.06;

	}

}

// ------------------------------------------------------------ lightning

export class Lightning {

	constructor( scene, clouds ) {

		this.clouds = clouds; this.wait = 5; this.age = 9; this.power = 0; this.enabled = true;
		this.strength = matchMedia?.( '(prefers-reduced-motion: reduce)' ).matches ? 0 : 1; // flashes are off for people who asked for less motion
		this.onStrike = []; // called with ( distance in metres )
		this.MAX = 700; // segments
		const g = this.geometry = new THREE.BufferGeometry();
		this.pos = new Float32Array( this.MAX * 12 ); this.edge = new Float32Array( this.MAX * 4 );
		const idx = []; for ( let i = 0; i < this.MAX; i ++ ) { const a = i * 4; idx.push( a, a + 1, a + 2, a + 2, a + 1, a + 3 ); for ( let k = 0; k < 4; k ++ ) this.edge[ a + k ] = k & 1 ? 1 : - 1; }
		g.setAttribute( 'position', new THREE.BufferAttribute( this.pos, 3 ) ); g.setAttribute( 'uv', new THREE.BufferAttribute( new Float32Array( this.MAX * 8 ), 2 ) ); g.setIndex( idx );
		for ( let i = 0; i < this.MAX * 4; i ++ ) g.attributes.uv.setX( i, i & 1 );
		this.glow = uniform( 0 );
		const m = new THREE.MeshBasicNodeMaterial( { transparent: true, depthWrite: true, alphaTest: 0.1, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, fog: false } );
		m.colorNode = vec3( 0.75, 0.84, 1 ).mul( this.glow );
		m.opacityNode = smoothstep( 0.5, 0, abs( uv().x.sub( 0.5 ) ) ).pow( 2 );
		this.mesh = new THREE.Mesh( g, m ); this.mesh.name = 'Lightning'; this.mesh.frustumCulled = false; this.mesh.visible = false; this.mesh.renderOrder = 21;
		scene.add( this.mesh );

	}

	strike( camera, distance = 1200 + Math.random() * 3800, bearing = null ) {

		const f = camera.getWorldDirection( new THREE.Vector3() ), a = ( bearing ?? ( Math.random() - 0.5 ) * 1.7 ) + Math.atan2( f.x, f.z ), c = camera.position, cu = this.clouds.u;
		const top = new THREE.Vector3( c.x + Math.sin( a ) * distance, cu.base.value + 150, c.z + Math.cos( a ) * distance ), end = top.clone().add( new THREE.Vector3( ( Math.random() - 0.5 ) * 500, 0, ( Math.random() - 0.5 ) * 500 ) ).setY( 0 );
		// midpoint displacement, with side branches that lose strength
		let n = 0; const side = new THREE.Vector3(), view = new THREE.Vector3();
		const seg = ( p, q, w ) => { if ( n >= this.MAX ) return; side.subVectors( q, p ).cross( view.subVectors( p, c ) ).normalize().multiplyScalar( w ); const o = n ++ * 12; [ p.clone().sub( side ), p.clone().add( side ), q.clone().sub( side ), q.clone().add( side ) ].forEach( ( v, k ) => v.toArray( this.pos, o + k * 3 ) ); };
		const grow = ( p, q, w, depth ) => {

			const len = p.distanceTo( q );
			if ( depth === 0 || len < 14 ) { seg( p, q, w ); return; }
			const m = p.clone().lerp( q, 0.4 + Math.random() * 0.2 ); m.x += ( Math.random() - 0.5 ) * len * 0.3; m.z += ( Math.random() - 0.5 ) * len * 0.3; m.y += ( Math.random() - 0.5 ) * len * 0.1;
			grow( p, m, w, depth - 1 ); grow( m, q, w, depth - 1 );
			if ( depth > 2 && Math.random() < 0.38 ) { const b = q.clone().sub( p ).multiplyScalar( 0.55 + Math.random() * 0.4 ); b.x += ( Math.random() - 0.5 ) * len; b.z += ( Math.random() - 0.5 ) * len; grow( m, m.clone().add( b ), w * 0.45, depth - 2 ); }

		};
		grow( top, end, distance * 0.0016 + 0.6, 7 );
		this.geometry.setDrawRange( 0, n * 6 ); this.geometry.attributes.position.needsUpdate = true;
		cu.flash.value.set( top.x, cu.base.value + 500, top.z, 0 );
		this.age = 0; this.power = THREE.MathUtils.clamp( 1.5 - distance / 5000, 0.5, 1.2 );
		for ( const h of this.onStrike ) h( distance );

	}

	/** returns the brightness of the flash, 0..~1 */
	update( dt, camera, activity ) {

		if ( this.enabled && activity > 0.3 && ( this.wait -= dt ) < 0 ) { this.wait = ( 4 + Math.random() * 11 ) / activity; this.strike( camera ); }
		this.age += dt;
		// one stroke and a single weaker return: a gentle flicker, below the rate that can trigger seizures
		const s = ( t0, d ) => this.age < t0 ? 0 : Math.exp( - ( this.age - t0 ) / d ), b = Math.max( s( 0, 0.13 ), s( 0.42, 0.24 ) * 0.55 ) * this.power * this.strength;
		this.glow.value = b * 42; this.mesh.visible = b > 0.02;
		this.clouds.u.flash.value.w = b * 0.45;
		return b;

	}

}

// Rain and thunder, made from noise. Uses an AudioContext you already have, so it follows the same volume and mute.
export class WeatherSound {

	/** get(): { ctx, out, noise } once sound is allowed, else null */
	constructor( get ) { this.get = get; this.rain = null; this.level = 1; }
	_ready() {

		const s = this.get(); if ( ! s ) return null;
		if ( ! this.rain ) { const { ctx } = s, src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), h = ctx.createBiquadFilter(); src.buffer = s.noise; src.loop = true; f.type = 'lowpass'; f.frequency.value = 6500; h.type = 'highpass'; h.frequency.value = 500; this.rain = ctx.createGain(); this.rain.gain.value = 0; src.connect( h ).connect( f ).connect( this.rain ).connect( s.out ); src.start(); }
		return s;

	}
	update( rain ) { const s = this._ready(); if ( s ) this.rain.gain.setTargetAtTime( rain * 0.55 * this.level, s.ctx.currentTime, 0.6 ); }
	thunder( distance ) { // sound takes three seconds a kilometre, and loses its crack on the way

		const s = this._ready(); if ( ! s ) return;
		const { ctx } = s, t = ctx.currentTime + distance / 343, src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain(), near = Math.max( 0.15, 1 - distance / 5500 );
		src.buffer = s.noise; src.playbackRate.value = 0.35; f.type = 'lowpass'; f.frequency.setValueAtTime( 120 + 900 * near * near, t ); f.frequency.exponentialRampToValueAtTime( 70, t + 4 );
		g.gain.setValueAtTime( 0, t ); g.gain.linearRampToValueAtTime( 1.6 * near * this.level, t + 0.08 + ( 1 - near ) * 0.5 );
		for ( let k = 1; k < 6; k ++ ) g.gain.linearRampToValueAtTime( ( Math.random() * 0.7 + 0.25 ) * near * Math.exp( - k * 0.45 ) * 1.5 * this.level, t + k * 0.75 );
		g.gain.linearRampToValueAtTime( 0, t + 6 );
		src.connect( f ).connect( g ).connect( s.out ); src.start( t, Math.random() * 2, 7 );

	}

}
