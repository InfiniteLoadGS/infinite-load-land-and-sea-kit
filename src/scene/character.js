// The walking character: a plain placeholder figure, seen from behind. Swap in your own; see "The character" in docs/GUIDE.md.
//
// The body is one watertight skinned mesh (assets/placeholder.json). Nothing about its movement is stored: the walk, run, jump, swim
// and idle are computed each frame. Feet follow a stepping path and two-bone IK puts them on the actual ground, so they
// stay planted on slopes.
//
// The bones it moves: hips, chest, head, and for each side ( L, R ) arm, fore, leg, shin, foot. Two extras are moved if your model
// has them: ear ( L, R ), which lag behind the bounce, and tail, which wags.
//
//   W A S D / arrows  walk        Shift  run        Space  jump        drag  look        wheel  camera distance
//   touch: left half of the screen is a thumbstick (push it far to run), right half looks, ⤒ jumps

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, varying, positionGeometry, positionWorld, mix, smoothstep, abs, max, length, step, saturate, color } from 'three/tsl';

const SCALE = 0.0125; // model centimetres to metres; the placeholder stands 1.43 m tall
const WALK = 1.9, RUN = 5.6, EYE = 1.25;
const THIGH = Math.hypot( 18, 1.5 ), SHIN = Math.hypot( 16, 1.5 ), REST_THIGH = Math.atan2( 1.5, 18 ), REST_SHIN = Math.atan2( - 1.5, 16 );
const { clamp, lerp, smoothstep: ease } = THREE.MathUtils;
const ease1 = ( rate, dt ) => 1 - Math.exp( - rate * dt );

// Plain grey, with dark joints and a test-dummy marker, so nobody mistakes it for the finished hero of their game.
// `positionGeometry` is the rest pose in model centimetres (Y up, facing +Z), so paint moves with the body.
function placeholderMaterial() {

	const m = new THREE.MeshStandardNodeMaterial( { metalness: 0 } );
	const p = varying( positionGeometry, 'vRest' ), ax = abs( p.x ), y = p.y, z = p.z;
	const inside = ( d, r ) => smoothstep( float( r ).add( 0.2 ), float( r ).sub( 0.2 ), d ); // 1 within r, soft over 4 mm
	const near = ( c, r ) => inside( length( vec3( ax, y, z ).sub( vec3( ...c ) ) ), r );
	// a disc in four quarters, seen along one axis
	const disc = ( u, v, r ) => ( { on: inside( length( vec2( u, v ) ), r ), dark: step( 0, u.mul( v ) ) } );

	const chest = disc( p.x, y.sub( 68 ), 4.6 ), head = disc( z.sub( 1 ), y.sub( 102 ), 3.6 );
	const joints = max( max( near( [ 22, 63, 1 ], 4.4 ), near( [ 9, 22, 1.5 ], 5.6 ) ), max( inside( abs( y.sub( 88 ) ), 2 ).mul( inside( ax, 7 ) ), inside( abs( y.sub( 56 ) ), 1.6 ).mul( inside( ax, 14 ) ) ) );
	const visor = inside( abs( y.sub( 103.5 ) ), 2.1 ).mul( inside( ax, 7.4 ) ).mul( step( 4, z ) );
	const boots = inside( y, 8 );
	const onChest = chest.on.mul( step( 4, z ) ), onHead = head.on.mul( step( 7.5, ax ) ).mul( step( 90, y ) );

	m.colorNode = Fn( () => {

		const c = vec3( color( '#aeb4b8' ) ).toVar();
		const paint = ( hex, k ) => c.assign( mix( c, vec3( color( hex ) ), saturate( k ) ) );
		paint( '#33383c', max( joints, boots ) );
		paint( '#15181a', visor );
		paint( '#f2b21c', max( onChest, onHead ) );
		paint( '#15181a', max( onChest.mul( chest.dark ), onHead.mul( head.dark ) ) );
		return vec4( c, 1 );

	} )();
	m.roughnessNode = mix( float( 0.62 ), float( 0.18 ), visor );
	return m;

}

// The terrain knows where hills cast shade and how much sky each spot sees; use both on the character.
function lightByLand( m, terrain ) {

	const land = varying( terrain.clip.sample( terrain.clip.light, positionWorld.xz ).xy, 'vCharLand' );
	m.receivedShadowNode = Fn( ( [ shadow ] ) => shadow.mul( land.x ) );
	m.aoNode = mix( float( 1 ), land.y, 0.6 );

}

export class Character {

	/**
	 * `terrain` gives the ground, `probes` the water surface.
	 * `model` is the address of a mesh in the format of assets/placeholder.json, `material` a node material for it.
	 */
	static async load( scene, terrain, probes, { model = new URL( '../../assets/placeholder.json', import.meta.url ).href, material = placeholderMaterial() } = {} ) {

		const data = await ( await fetch( model ) ).json();
		return new Character( scene, terrain, probes, data, material );

	}

	constructor( scene, terrain, probes, data, material = placeholderMaterial() ) {

		lightByLand( material, terrain );

		this.terrain = terrain; this.probes = probes; this.probe = probes.allocate( 1 );
		this.ground = ( x, z ) => terrain.height( x, z, - 100 );
		this.solids = null; // debris/colliders.js: boulders and logs to stand on, trunks to walk around
		this.floor = ( x, z ) => this.solids ? this.solids.ground( x, z, this.position.y ) : this.ground( x, z );
		const g = new THREE.BufferGeometry();
		g.setAttribute( 'position', new THREE.Float32BufferAttribute( data.position.map( ( v ) => v / 10 ), 3 ) );
		g.setAttribute( 'normal', new THREE.Float32BufferAttribute( data.normal.map( ( v ) => v / 127 ), 3 ) );
		g.setAttribute( 'skinIndex', new THREE.Uint16BufferAttribute( data.skinIndex, 4 ) );
		g.setAttribute( 'skinWeight', new THREE.Float32BufferAttribute( data.skinWeight.map( ( v ) => v / 255 ), 4 ) );
		g.setIndex( data.index );
		const bones = data.bones.map( ( b ) => { const o = new THREE.Bone(); o.name = b.name; return o; } );
		data.bones.forEach( ( b, i ) => {

			const at = new THREE.Vector3( ...b.head );
			if ( b.parent >= 0 ) { at.sub( new THREE.Vector3( ...data.bones[ b.parent ].head ) ); bones[ b.parent ].add( bones[ i ] ); }
			bones[ i ].position.copy( at );

		} );
		this.b = Object.fromEntries( bones.map( ( b ) => [ b.name, b ] ) );
		this.hipRest = this.b.hips.position.clone();
		const mesh = this.mesh = new THREE.SkinnedMesh( g, material );
		mesh.add( bones[ 0 ] );
		mesh.bind( new THREE.Skeleton( bones ) );
		mesh.frustumCulled = false; mesh.castShadow = true; mesh.receiveShadow = true;
		this.root = new THREE.Group();
		this.root.name = 'Character';
		this.root.scale.setScalar( SCALE );
		this.root.add( mesh );
		this.root.visible = false;
		scene.add( this.root );

		Object.assign( this, { active: false, placed: false, position: new THREE.Vector3(), velocity: new THREE.Vector3(), vy: 0, grounded: true, swimming: false, heading: 0, turn: 0,
			yaw: 0, pitch: - 0.16, distance: 4.6, camDistance: 4.6, phase: 0, clock: 0, speed: 0, swim: 0, air: 0, sink: 0, feet: [ 0, 0 ], ear: 0, earV: 0, squash: 0, keys: {}, stick: new THREE.Vector2(), jumpHeld: false } );

	}

	bindInput( dom, camera ) {

		const pts = new Map();
		const pad = this.pad = document.createElement( 'div' );
		pad.className = 'walkpad';
		pad.innerHTML = '<div class="stick"><i></i></div><button aria-label="Jump">⤒</button>';
		document.body.appendChild( pad );
		const base = pad.firstChild, knob = base.firstChild, jump = pad.lastChild;
		jump.addEventListener( 'pointerdown', ( e ) => { e.preventDefault(); this.keys.Space = true; } );
		for ( const ev of [ 'pointerup', 'pointercancel', 'pointerleave' ] ) jump.addEventListener( ev, () => { this.keys.Space = false; } );
		dom.addEventListener( 'pointerdown', ( e ) => {

			if ( ! this.active ) return;
			const stick = e.pointerType === 'touch' && e.clientX < innerWidth * 0.45 && ! [ ...pts.values() ].some( ( p ) => p.stick );
			pts.set( e.pointerId, { stick, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY } );
			try { dom.setPointerCapture( e.pointerId ); } catch { /* a synthetic or already released pointer */ }
			if ( stick ) { base.style.left = e.clientX + 'px'; base.style.top = e.clientY + 'px'; base.classList.add( 'on' ); }

		} );
		dom.addEventListener( 'pointermove', ( e ) => {

			const p = pts.get( e.pointerId );
			if ( ! p || ! this.active ) return;
			if ( p.stick ) {

				this.stick.set( e.clientX - p.x0, e.clientY - p.y0 ).divideScalar( 60 );
				if ( this.stick.length() > 1.25 ) this.stick.setLength( 1.25 );
				knob.style.transform = `translate(${ this.stick.x * 40 }px, ${ this.stick.y * 40 }px)`;

			} else {

				this.yaw -= ( e.clientX - p.x ) * 0.0052; this.pitch = clamp( this.pitch - ( e.clientY - p.y ) * 0.0042, - 1.25, 0.55 );

			}
			p.x = e.clientX; p.y = e.clientY;

		} );
		const end = ( e ) => { const p = pts.get( e.pointerId ); pts.delete( e.pointerId ); if ( p && p.stick ) { this.stick.set( 0, 0 ); knob.style.transform = ''; base.classList.remove( 'on' ); } };
		dom.addEventListener( 'pointerup', end ); dom.addEventListener( 'pointercancel', end );
		dom.addEventListener( 'wheel', ( e ) => { if ( this.active ) { e.preventDefault(); this.distance = clamp( this.distance * Math.exp( e.deltaY * 0.001 ), 1.8, 14 ); } }, { passive: false } );
		const key = ( v ) => ( e ) => {

			if ( ! this.active || ( v && e.target && /INPUT|SELECT|TEXTAREA/.test( e.target.tagName ) ) ) return;
			this.keys[ e.code ] = v;
			if ( /^(Arrow|Space)/.test( e.code ) ) e.preventDefault();

		};
		addEventListener( 'keydown', key( true ) ); addEventListener( 'keyup', key( false ) );
		addEventListener( 'blur', () => { this.keys = {}; } );

	}

	place( x, z, heading ) {

		this.position.set( x, this.ground( x, z ), z );
		this.velocity.set( 0, 0, 0 ); this.vy = 0; this.speed = 0; this.grounded = true; this.sink = 0;
		this.heading = heading; this.yaw = heading + Math.PI; this.pitch = - 0.16; this.camDistance = this.distance;
		this.placed = true;

	}

	/** Dry, gentle ground nearest to a point, or null. */
	findSpot( x, z, reach = 400 ) {

		const ok = ( px, pz ) => {

			const h = this.ground( px, pz );
			if ( h < 0.9 ) return false;
			for ( const r of [ 1.5, 6 ] ) for ( let k = 0; k < 6; k ++ ) if ( Math.abs( this.ground( px + Math.cos( k * 1.047 ) * r, pz + Math.sin( k * 1.047 ) * r ) - h ) > 0.15 + r * 0.24 ) return false;
			return true;

		};
		if ( ok( x, z ) ) return { x, z };
		for ( let r = 3; r < reach; r += Math.max( 3, r * 0.06 ) ) for ( let k = 0; k < 28; k ++ ) { const a = k / 28 * Math.PI * 2, px = x + Math.cos( a ) * r, pz = z + Math.sin( a ) * r; if ( ok( px, pz ) ) return { x: px, z: pz }; }
		return null;

	}

	setActive( on ) { this.active = on; this.keys = {}; this.stick.set( 0, 0 ); this.root.visible = this.placed; this.pad?.classList.toggle( 'show', on ); }

	// ------------------------------------------------------------ movement

	update( dt, camera ) {

		if ( ! this.placed ) return;
		dt = Math.min( dt, 0.05 );
		this.clock += dt;
		const k = this.active ? this.keys : {}, on = ( ...a ) => a.some( ( x ) => k[ x ] ) ? 1 : 0, P = this.position, V = this.velocity;
		let ix = on( 'KeyD', 'ArrowRight' ) - on( 'KeyA', 'ArrowLeft' ) + this.stick.x, iz = on( 'KeyS', 'ArrowDown' ) - on( 'KeyW', 'ArrowUp' ) + this.stick.y;
		const amount = Math.hypot( ix, iz ), run = on( 'ShiftLeft', 'ShiftRight' ) || this.stick.length() > 1.05;
		if ( amount > 1 ) { ix /= amount; iz /= amount; }
		const s = Math.sin( this.yaw ), c = Math.cos( this.yaw );
		let wx = ix * c + iz * s, wz = iz * c - ix * s;
		const moving = amount > 0.08;

		// water: wade, then swim
		this.probes.set( this.probe, P.x, P.z );
		const g0 = this.ground( P.x, P.z ), river = this.terrain.riverDepth( P.x, P.z ), waves = this.probes.ready ? this.probes.height( this.probe ) : 0;
		const sea = river > 0.03 ? Math.max( waves, g0 + river ) : waves, depth = sea - g0, under = this.floor( P.x, P.z ), wet = ( g0 < 0.8 || river > 0.03 ) && ! ( under > sea - 0.25 && P.y > sea - 0.5 ); // on a bridge or a stone you stay dry
		if ( ! wet ) this.swimming = false; else if ( ! this.swimming && depth > 1.05 && P.y < sea - 0.6 ) this.swimming = true; else if ( this.swimming && depth < 0.85 ) { this.swimming = false; this.vy = 0; }

		// slower uphill, and cliffs stop you
		let speed = this.swimming ? ( run ? 2.4 : 1.5 ) : ( run ? RUN : WALK ) * ( 1 - 0.45 * clamp( depth / 1.05, 0, 1 ) * ( wet ? 1 : 0 ) );
		if ( moving && this.grounded && ! this.swimming ) {

			const climb = ( this.floor( P.x + wx * 0.8, P.z + wz * 0.8 ) - under ) / ( 0.8 * Math.max( Math.hypot( wx, wz ), 0.3 ) );
			speed *= climb > 0 ? clamp( 1.15 - climb * 0.75, 0, 1 ) : clamp( 1 + climb * 0.25, 0.6, 1 );

		}
		const grip = ease1( this.grounded || this.swimming ? 9 : 1.6, dt );
		V.x += ( wx * speed - V.x ) * grip; V.z += ( wz * speed - V.z ) * grip;
		const x0 = P.x, z0 = P.z;
		P.x += V.x * dt; P.z += V.z * dt;
		if ( this.solids && this.solids.resolve( P ) ) { V.x = ( P.x - x0 ) / dt; V.z = ( P.z - z0 ) / dt; } // slide along it
		const flat = Math.hypot( V.x, V.z );
		this.speed += ( flat - this.speed ) * ease1( 14, dt );

		if ( moving ) {

			const want = Math.atan2( V.x, V.z ), d = Math.atan2( Math.sin( want - this.heading ), Math.cos( want - this.heading ) ), t = d * ease1( 9, dt );
			this.heading += t; this.turn += ( clamp( t / dt * 0.05, - 0.35, 0.35 ) - this.turn ) * ease1( 8, dt );
			this.yaw -= ix * dt * 0.55; // the camera drifts round behind you

		} else this.turn *= 1 - ease1( 8, dt );

		const g = this.floor( P.x, P.z );
		if ( this.swimming ) { P.y += ( sea - 1.02 - P.y ) * ease1( 7, dt ); this.vy = 0; this.grounded = false; if ( P.y < g ) P.y = g; } else {

			if ( k.Space && this.grounded && ! this.jumpHeld ) { this.vy = 5.4; this.grounded = false; }
			if ( this.grounded ) {

				if ( P.y - g > 0.5 ) this.grounded = false; else P.y += ( g - P.y ) * ease1( 22, dt );
				this.vy = 0;

			}
			if ( ! this.grounded ) {

				this.vy -= 14 * dt; P.y += this.vy * dt;
				if ( P.y <= g ) { P.y = g; this.squash = clamp( - this.vy / 9, 0, 1 ); this.grounded = true; this.vy = 0; }

			}

		}
		this.jumpHeld = !! k.Space;
		this._animate( dt );
		if ( this.active ) this._camera( dt, camera );

	}

	_camera( dt, camera ) {

		const P = this.position, dir = new THREE.Vector3( - Math.sin( this.yaw ) * Math.cos( this.pitch ), Math.sin( this.pitch ), - Math.cos( this.yaw ) * Math.cos( this.pitch ) );
		const pivot = this.pivot || ( this.pivot = new THREE.Vector3( P.x, P.y + EYE, P.z ) );
		if ( pivot.distanceTo( P ) > 8 ) pivot.set( P.x, P.y + EYE, P.z );
		pivot.x = P.x; pivot.z = P.z; pivot.y += ( P.y + EYE - pivot.y ) * ease1( 11, dt ); // bumps do not shake the view
		// pull in when a hillside is in the way
		let clear = this.distance;
		for ( let d = 0.6; d <= this.distance; d += 0.35 ) if ( pivot.y - dir.y * d < Math.max( this.solids ? this.solids.ground( pivot.x - dir.x * d, pivot.z - dir.z * d ) : this.ground( pivot.x - dir.x * d, pivot.z - dir.z * d ), - 0.2 ) + 0.25 ) { clear = Math.max( 1, d - 0.35 ); break; }
		this.camDistance += ( clear - this.camDistance ) * ease1( clear < this.camDistance ? 18 : 3, dt );
		camera.position.copy( pivot ).addScaledVector( dir, - this.camDistance );
		camera.position.y = Math.max( camera.position.y, Math.max( this.ground( camera.position.x, camera.position.z ), - 0.2 ) + 0.35 );
		camera.lookAt( pivot );

	}

	// ------------------------------------------------------------ pose

	_animate( dt ) {

		const b = this.b, v = this.speed, t = this.clock, P = this.position;
		this.swim += ( ( this.swimming ? 1 : 0 ) - this.swim ) * ease1( 6, dt );
		this.air += ( ( ! this.grounded && ! this.swimming ? 1 : 0 ) - this.air ) * ease1( 12, dt );
		this.squash *= 1 - ease1( 9, dt );
		const go = ease( v, 0.05, 0.9 ), run = ease( v, 2.2, 4.6 ), still = 1 - go;

		// one full stride covers what the stubby legs can reach during ground contact, so feet do not slide
		const reach = lerp( 9, 19, clamp( v / 1.9, 0, 1 ) ), duty = lerp( 0.6, 0.36, run ), stride = 2 * reach / duty * SCALE;
		this.phase = ( this.phase + ( this.swimming ? 1.5 + v * 0.4 : v / stride ) * dt ) % 1;
		const ph = this.phase * Math.PI * 2;

		this.root.position.copy( P );
		this.root.rotation.y = this.heading;

		const bob = lerp( 0.8, 3.2, run ) * go * Math.sin( ph * 2 + 0.6 ), breath = Math.sin( t * 1.9 );
		const lean = lerp( 0.06, 0.3, run ) * go;

		// feet: where the stepping path wants them, moved up or down to the real ground
		const hipX = 9, cosH = Math.cos( this.heading ), sinH = Math.sin( this.heading ), feet = [];
		let drop = 0;
		for ( let i = 0; i < 2; i ++ ) {

			const side = i ? - 1 : 1, p = ( this.phase + i * 0.5 ) % 1;
			let z, lift = 0, pitch = 0;
			if ( p < duty ) { z = reach * ( 1 - 2 * p / duty ); pitch = - 0.25 * run * ( 1 - p / duty ) + 0.5 * ease( p / duty, 0.7, 1 ); }
			else { const q = ( p - duty ) / ( 1 - duty ), e = q * q * ( 3 - 2 * q ); z = - reach + 2 * reach * e; lift = Math.sin( q * Math.PI ) * lerp( 5, 13, run ); pitch = lerp( 0.7, - 0.3, e ); }
			z = z * go + still * ( i ? - 1.5 : 1.5 ); lift *= go; pitch *= go;
			let off = 0;
			if ( this.grounded ) {

				const lx = side * hipX * SCALE, lz = z * SCALE;
				off = clamp( ( this.floor( P.x + lx * cosH + lz * sinH, P.z - lx * sinH + lz * cosH ) - P.y ) / SCALE, - 16, 14 );

			}
			this.feet[ i ] += ( off - this.feet[ i ] ) * ease1( 20, dt );
			drop = Math.min( drop, this.feet[ i ] );
			feet.push( { side, z, y: 6 + lift + this.feet[ i ], pitch } );

		}
		this.sink += ( drop - this.sink ) * ease1( 14, dt );
		const swimTilt = 0.55 * this.swim;
		b.hips.position.set( Math.sin( ph ) * 1.3 * go * ( 1 - run ), this.hipRest.y - 1.4 - lerp( 0, 2, run ) * go + bob + this.sink - this.squash * 8 + breath * 0.15 * still, 0 );
		b.hips.rotation.set( lean * 0.35 + swimTilt, Math.sin( ph ) * 0.16 * go, - this.turn * 0.5 + Math.sin( ph ) * 0.05 * go );
		b.chest.rotation.set( lean * 0.6 + breath * 0.012 + this.squash * 0.25, - Math.sin( ph ) * 0.3 * go, Math.sin( ph ) * 0.04 * go );

		// legs: two-bone IK in the plane the character walks in
		const hp = b.hips.rotation.x;
		feet.forEach( ( f, i ) => {

			const n = i ? 'R' : 'L';
			let ty = f.y - ( b.hips.position.y - 2 ), tz = f.z;
			if ( this.air > 0.01 ) { ty = lerp( ty, i ? - 25 : - 20, this.air ); tz = lerp( tz, i ? - 9 : 7, this.air ); }
			if ( this.swim > 0.01 ) { const a = ph + i * Math.PI; ty = lerp( ty, - 27 + Math.cos( a ) * 4, this.swim ); tz = lerp( tz, - 5 + Math.sin( a ) * 13, this.swim ); }
			const d = clamp( Math.hypot( ty, tz ), 9, THIGH + SHIN - 0.15 ), dir = Math.atan2( tz, - ty );
			const a1 = Math.acos( clamp( ( THIGH * THIGH + d * d - SHIN * SHIN ) / ( 2 * THIGH * d ), - 1, 1 ) ), a2 = Math.acos( clamp( ( SHIN * SHIN + d * d - THIGH * THIGH ) / ( 2 * SHIN * d ), - 1, 1 ) );
			const up = - ( dir + a1 - REST_THIGH ), low = - ( dir - a2 - REST_SHIN );
			b[ 'leg' + n ].rotation.set( up - hp, 0, 0 );
			b[ 'shin' + n ].rotation.x = low - up;
			const slope = this.grounded ? clamp( Math.atan2( this.floor( P.x, P.z ) - this.floor( P.x + sinH * 0.35, P.z + cosH * 0.35 ), 0.35 ), - 0.6, 0.6 ) : 0;
			b[ 'foot' + n ].rotation.x = f.pitch + slope + 0.5 * this.air + 0.6 * this.swim - low;

			// arms swing against the legs; elbows fold for running, paddle for swimming, spread in the air
			const sw = Math.sin( ph + ( i ? 0 : Math.PI ) + 0.4 ), sd = f.side, a = ph + i * Math.PI;
			const arm = b[ 'arm' + n ], fore = b[ 'fore' + n ];
			arm.rotation.set( lerp( lerp( sw * lerp( 0.5, 0.95, run ) * go - 0.12 * run, - 0.5, this.air ), - 1.3 + Math.cos( a ) * 0.55, this.swim ), 0, sd * ( lerp( - 0.3, - 0.22, go ) + breath * 0.012 + this.air * 1.05 + this.swim * 0.35 ) );
			fore.rotation.set( lerp( - 0.18 - lerp( 0.15, 1.15, run ) * go - Math.max( sw, 0 ) * 0.2 * go, - 0.5 + Math.sin( a ) * 0.35, this.swim ), 0, 0 );

		} );

		// head: stays level, glances around when idle, follows turns
		const glance = still * Math.sin( t * 0.43 ) * Math.sin( t * 0.17 + 1 );
		b.head.rotation.set( - ( hp + b.chest.rotation.x ) * 0.92 + Math.sin( ph * 2 + 1.4 ) * 0.03 * go + breath * 0.012, Math.sin( ph ) * 0.12 * go + glance * 0.65 + this.turn * 0.9, glance * 0.12 );

		// if the model has them: ears lag behind the bounce, and the tail is always pleased
		const push = - bob * 0.02 - this.vy * 0.05 - v * 0.028;
		this.earV += ( ( push - this.ear ) * 180 - this.earV * 13 ) * dt; this.ear = clamp( this.ear + this.earV * dt, - 0.6, 0.5 );
		if ( b.earL && b.earR ) for ( const n of [ 'L', 'R' ] ) b[ 'ear' + n ].rotation.set( this.ear, 0, ( n === 'L' ? - 1 : 1 ) * ( 0.04 + Math.abs( this.ear ) * 0.2 + ( Math.sin( t * 1.3 + ( n === 'L' ? 0 : 2 ) ) > 0.985 ? 0.18 : 0 ) ) );
		if ( b.tail ) b.tail.rotation.set( 0.1, Math.sin( t * lerp( 9, 17, go ) ) * lerp( 0.35, 0.5, go ), 0 );

	}

}
