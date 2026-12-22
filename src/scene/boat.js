// A small drivable motorboat. It floats on the same GPU buoyancy probes as everything else; the engine,
// hull drag and rudder are extra forces added on top, so it pitches over swells, rolls in turns and
// gets thrown around in a storm by the actual waves.
//
// Keys: W/S or ↑/↓ throttle, A/D or ←/→ steer. On touch screens, buttons appear while driving.

import * as THREE from 'three/webgpu';
import { FloatingBody } from '../ocean/buoyancy.js';
import { BoatSound } from './sound.js';
import { CLUMP, WISP, MIST } from './splash.js';

const V = ( x, y, z ) => new THREE.Vector3( x, y, z );

function buildBoat() {

	const g = new THREE.Group();
	const L = 5.4, W = 2.1, H = 1.0;

	// hull: a box pinched to a raised bow and narrowed towards the keel
	const geo = new THREE.BoxGeometry( L, H, W, 24, 6, 8 );
	const p = geo.attributes.position;
	for ( let i = 0; i < p.count; i ++ ) {

		let x = p.getX( i ), y = p.getY( i ), z = p.getZ( i );
		const bow = THREE.MathUtils.smoothstep( x, 0.4, L / 2 );
		const keel = THREE.MathUtils.smoothstep( - y, 0, H / 2 );
		z *= ( 1 - bow * 0.9 ) * ( 1 - keel * 0.45 * ( 0.4 + bow ) );
		y += bow * bow * 0.35 * ( y + H / 2 ); // bow sheer
		if ( y < 0 ) y *= 1 - bow * 0.5; // forefoot rises
		p.setXYZ( i, x, y, z );

	}
	geo.computeVertexNormals();
	const white = new THREE.MeshStandardNodeMaterial( { color: 0xf3f1ec, roughness: 0.35 } );
	const navy = new THREE.MeshStandardNodeMaterial( { color: 0x1b3a5c, roughness: 0.45 } );
	const deckMat = new THREE.MeshStandardNodeMaterial( { color: 0xc9c2b4, roughness: 0.8 } );
	const dark = new THREE.MeshStandardNodeMaterial( { color: 0x23272b, roughness: 0.5, metalness: 0.3 } );
	const glass = new THREE.MeshStandardNodeMaterial( { color: 0x9fc6d8, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.45 } );

	const hull = new THREE.Mesh( geo, white );
	g.add( hull );

	// boot stripe just above the waterline
	const stripe = new THREE.Mesh( new THREE.BoxGeometry( L * 0.78, 0.1, W * 1.005 ), navy );
	stripe.position.set( - 0.45, - 0.12, 0 );
	g.add( stripe );

	// deck, console with windscreen, seats, outboard
	const deck = new THREE.Mesh( new THREE.BoxGeometry( L * 0.7, 0.04, W * 0.86 ), deckMat );
	deck.position.set( - 0.55, H / 2 + 0.01, 0 );
	const consoleBox = new THREE.Mesh( new THREE.BoxGeometry( 0.7, 0.9, 0.8 ), white );
	consoleBox.position.set( 0.15, H / 2 + 0.47, 0 );
	const screen = new THREE.Mesh( new THREE.BoxGeometry( 0.05, 0.45, 0.85 ), glass );
	screen.position.set( 0.5, H / 2 + 1.05, 0 );
	screen.rotation.z = - 0.45;
	const wheel = new THREE.Mesh( new THREE.TorusGeometry( 0.16, 0.025, 8, 20 ), dark );
	wheel.position.set( - 0.22, H / 2 + 0.95, 0 );
	wheel.rotation.y = Math.PI / 2;
	wheel.rotation.x = 0.5;
	const seat = new THREE.Mesh( new THREE.BoxGeometry( 0.55, 0.45, 1.5 ), navy );
	seat.position.set( - 1.25, H / 2 + 0.24, 0 );
	const motor = new THREE.Group();
	const cowl = new THREE.Mesh( new THREE.BoxGeometry( 0.55, 0.6, 0.45 ), dark );
	cowl.position.y = 0.55;
	const shaft = new THREE.Mesh( new THREE.BoxGeometry( 0.16, 1.1, 0.12 ), dark );
	shaft.position.y = - 0.2;
	const prop = new THREE.Mesh( new THREE.CylinderGeometry( 0.17, 0.17, 0.05, 10 ), dark );
	prop.rotation.z = Math.PI / 2;
	prop.position.set( - 0.1, - 0.7, 0 );
	motor.add( cowl, shaft, prop );
	motor.position.set( - L / 2 - 0.25, 0.2, 0 );
	g.add( deck, consoleBox, screen, wheel, seat, motor );

	// running lights
	const lamp = ( c, z ) => {

		const m = new THREE.Mesh( new THREE.SphereGeometry( 0.06, 8, 6 ), new THREE.MeshStandardNodeMaterial( { color: 0x111111, emissive: c, emissiveIntensity: 3 } ) );
		m.position.set( 1.8, H / 2 + 0.15, z );
		return m;

	};
	g.add( lamp( 0xff2a1a, 0.55 ), lamp( 0x22ff55, - 0.55 ) );

	g.traverse( ( o ) => { o.castShadow = true; } );
	return { group: g, motor, L };

}

// Wrap a loaded model (bow along +x, keel at y = -0.5, 5.4 m long; see assets/README) as the boat.
function wrapModel( gltf ) {

	const group = new THREE.Group();
	const model = gltf.scene;
	model.traverse( ( o ) => {

		if ( o.isMesh ) {

			o.castShadow = true;
			o.receiveShadow = true;
			const m = o.material;
			if ( m ) { m.side = THREE.DoubleSide; m.envMapIntensity = 1; }

		}

	} );
	group.add( model );
	return { group, motor: null, L: 5.4, model: true };

}

export function createBoat( scene, probes, foam, spawn, heading = 0, gltf = null, spray = null ) {

	const { group, motor, L, model } = gltf ? wrapModel( gltf ) : buildBoat();
	group.position.copy( spawn );
	group.rotation.y = heading;
	group.name = 'Motorboat';
	scene.add( group );

	// Each probe stands for a vertical slab of hull from the keel (y = -0.5) to the deck (y = +0.5),
	// so draft = hull depth and the probes sit at mid-depth. With 1400 kg (a real 5.4 m bowrider) on
	// ~3.6 m³ the waterline settles at y ≈ -0.15, the bottom of the boot stripe, hiding the antifouling paint.
	// spread so their centre of buoyancy sits over the centre of mass (otherwise the boat trims bow-down
	// and lifts its stern out of the water)
	const points = [ V( 2.0, 0, 0 ), V( 1.3, 0, 0.55 ), V( 1.3, 0, - 0.55 ), V( 0.3, 0, 0.8 ), V( 0.3, 0, - 0.8 ),
		V( - 0.9, 0, 0.85 ), V( - 0.9, 0, - 0.85 ), V( - 2.1, 0, 0.8 ), V( - 2.1, 0, - 0.8 ) ];
	const STERN = [ 7, 8 ], BOW = [ 0, 1, 2 ];
	const body = new FloatingBody( probes, group, {
		mass: 1400, size: V( 5.4, 1.4, 2.1 ), points, volume: 3.6, draft: 1.0, drag: 0.08, angularDrag: 1.0, damping: 0.55, followSurface: true, maxSpeed: 16,
	} );
	const sound = new BoatSound();

	const state = {
		throttle: 0, steer: 0, // smoothed, -1..1
		input: { up: false, down: false, left: false, right: false },
		speed: 0, // m/s forward
		driving: false,
	};

	const MAX_THRUST = 7500; // N, sized for a top speed in the mid 20s of knots
	const fwd = new THREE.Vector3(), side = new THREE.Vector3(), rel = new THREE.Vector3();

	body.extraForces = ( force, torque, dt, b ) => {

		const q = group.quaternion;
		fwd.set( 1, 0, 0 ).applyQuaternion( q );
		side.set( 0, 0, 1 ).applyQuaternion( q );
		const wetHull = b.submerged.reduce( ( a, s ) => a + s, 0 ) / b.submerged.length;
		const wetStern = STERN.reduce( ( a, i ) => a + b.submerged[ i ], 0 ) / STERN.length;

		// engine: pushes along the hull at the propeller, only while it is in the water. (Pushing horizontally instead
		// gains leverage as the bow lifts, which can stand the boat on its tail.)
		const propWet = Math.min( 1, wetStern * 7 ); // it hangs below the keel, so a little water is enough
		const thrust = state.throttle * ( state.throttle < 0 ? 0.45 : 1 ) * MAX_THRUST * propWet;
		const thrustF = fwd.clone().multiplyScalar( thrust );
		force.add( thrustF );
		torque.add( V( - L / 2 - 0.3, - 0.3, 0 ).applyQuaternion( q ).cross( thrustF ) );
		state.propWet = propWet;

		// hull drag: slippery forwards, very resistant sideways (the keel), quadratic in speed
		rel.copy( b.velocity );
		const vf = rel.dot( fwd ), vs = rel.dot( side );
		const wet = Math.min( 1, wetHull * 2.5 );
		force.addScaledVector( fwd, - 75 * vf * Math.abs( vf ) * wet - 160 * vf * wet );
		force.addScaledVector( side, - 1200 * vs * Math.abs( vs ) * wet - 2000 * vs * wet );

		// steering: the outboard swivels, so it turns even at low speed; faster gives more bite
		const yaw = - state.steer * ( 1750 * vf + 0.18 * Math.abs( thrust ) * Math.sign( state.throttle || 1 ) ) * Math.min( 1, wetStern * 3 );
		torque.y += yaw;
		torque.y -= b.angular.y * 5600 * wet; // yaw damping
		// lean into turns a little, like a planing hull
		torque.addScaledVector( fwd, state.steer * Math.min( Math.abs( vf ), 12 ) * 350 * wet );
		// planing: at speed the hull is lifted and trims bow-up a few degrees
		force.y += Math.min( Math.abs( vf ), 14 ) ** 2 * 24 * wet;
		// bow-up trim, easing off as the bow rises
		const pitch = Math.asin( THREE.MathUtils.clamp( fwd.y, - 1, 1 ) );
		torque.addScaledVector( side, 3400 * THREE.MathUtils.smoothstep( vf, 1, 8 ) * wet * THREE.MathUtils.clamp( 1 - pitch / 0.16, - 1, 1 ) );
		// the wide flat stern resists pitching while it is in the water
		torque.addScaledVector( side, - b.angular.dot( side ) * 5200 * wet );

		// slamming load: water hit fast pushes back with the square of the closing speed, so the bow lands
		// with a jolt and is caught instead of sinking softly in
		for ( const i of BOW ) {

			const c = b.closing[ i ], sub = b.submerged[ i ];
			if ( c < 0.8 || sub < 0.02 || sub > 0.7 ) continue;
			const F = Math.min( 520 * c * c, 5500 ) * ( 1 - sub );
			force.y += F;
			torque.add( rel.subVectors( b.world[ i ], group.position ).clone().cross( V( 0, F, 0 ) ) );

		}

		state.speed = vf;

	};

	// ------------------------------------------------------------ water around the hull
	// Water height at boat-local (x, side), interpolated between the hull probes on that side.
	const SIDES = { 1: [ 0, 1, 3, 5, 7 ], [ - 1 ]: [ 0, 2, 4, 6, 8 ] };
	function waterAt( x, s ) {

		const ids = SIDES[ s ];
		let k = 0;
		while ( k < 3 && x < points[ ids[ k + 1 ] ].x ) k ++;
		const a = ids[ k ], b = ids[ k + 1 ];
		const t = THREE.MathUtils.clamp( ( x - points[ a ].x ) / ( points[ b ].x - points[ a ].x ), - 0.5, 1.4 );
		return THREE.MathUtils.lerp( probes.height( body.base + a ), probes.height( body.base + b ), t );

	}
	// hull shape near the waterline, measured from the model: half width and keel height along x
	const halfWidth = ( x ) => x > 0 ? 0.79 * Math.sqrt( Math.max( 0, 1 - ( x / 2.35 ) ** 2.6 ) ) : 0.79;
	const keel = ( x ) => x < 0.9 ? - 0.5 : - 0.5 + 0.55 * ( ( x - 0.9 ) / 1.5 ) ** 1.8;
	const toWorld = ( x, y, z ) => V( x, y, z ).applyQuaternion( group.quaternion ).add( group.position );
	// how far forward the water touches the hull
	function entryX() {

		for ( let x = 2.3; x > - 1.5; x -= 0.2 ) if ( ( waterAt( x, 1 ) + waterAt( x, - 1 ) ) / 2 > toWorld( x, keel( x ), 0 ).y + 0.04 ) return x;
		return - 1.5;

	}
	if ( spray ) spray.surface = ( x, z ) => {

		const f = fwd, dx = x - group.position.x, dz = z - group.position.z;
		return waterAt( THREE.MathUtils.clamp( dx * f.x + dz * f.z, - 2.6, 2.6 ), dx * side.x + dz * side.z > 0 ? 1 : - 1 );

	};

	// ------------------------------------------------------------ slams
	// One landing = one event. The bow has to have been out of the water for a moment, and hull and water have to be
	// closing fast when it goes back in. Closing speed is smoothed, so jitter in the wave readback cannot set it off.
	const slam = { out: 0, wait: 0, peak: 0, age: 9, dur: 0.2, strength: 0, debt: 0 };
	const bowMean = ( arr ) => ( arr[ 0 ] + arr[ 1 ] + arr[ 2 ] ) / 3;
	function detectSlam( dt ) {

		const wet = bowMean( body.submerged ), c = bowMean( body.closing );
		slam.wait -= dt; slam.age += dt;
		if ( wet < 0.12 ) { slam.out = Math.min( slam.out + dt, 1 ); slam.peak = Math.max( c, slam.peak * Math.exp( - dt * 6 ) ); return; }
		slam.peak = Math.max( c, slam.peak );
		if ( wet < 0.24 ) return;
		if ( slam.out > 0.1 && slam.wait <= 0 && slam.peak > 1.5 ) {

			slam.strength = THREE.MathUtils.clamp( ( slam.peak - 1.1 ) / 3.2, 0.1, 1 );
			slam.age = 0; slam.dur = 0.1 + 0.12 * slam.strength; slam.wait = 0.6; slam.debt = 0;
			sound.slam( slam.strength );

		}
		slam.out = 0; slam.peak = 0;

	}

	const rand = ( a, b ) => a + Math.random() * ( b - a );
	// slowly varying 0..1 along the hull and in time: groups the spray into fingers with gaps between them
	const fingers = ( x, t ) => { const n = Math.sin( x * 7.1 + t * 9 ) + Math.sin( x * 12.7 - t * 14 + 1.3 ) * 0.7 + Math.sin( x * 3.1 + t * 5.3 ); return THREE.MathUtils.clamp( 0.5 + n * 0.3, 0.05, 1 ); };
	let clock = 0, sprayDebt = 0;

	// one clump leaving the hull side at boat-local x: out and up, carrying part of the boat's own motion
	function throwWater( x, s, out, up, carry, dt, opt ) {

		const w = toWorld( x, 0, s * ( halfWidth( x ) + 0.05 ) );
		const v = body.velocity, back = Math.random() * dt; // spread along this frame's travel
		spray.emit( w.x - v.x * back, waterAt( x, s ) + rand( 0, 0.08 ), w.z - v.z * back,
			side.x * s * out + v.x * carry, up, side.z * s * out + v.z * carry, opt );

	}

	function emitSpray( dt ) {

		clock += dt;
		const speed = Math.max( state.speed, 0 ), entry = entryX();
		fwd.set( 1, 0, 0 ).applyQuaternion( group.quaternion );
		side.set( 0, 0, 1 ).applyQuaternion( group.quaternion );

		// landing: a low sheet squeezed out from under both sides of the bow, over a tenth of a second or two
		if ( slam.age < slam.dur ) {

			const k = slam.strength, left = 1 - slam.age / slam.dur;
			slam.debt += ( 50 + 330 * k ) / slam.dur * dt * ( 0.4 + 1.2 * left );
			for ( ; slam.debt >= 1; slam.debt -- ) {

				const s = Math.random() < 0.5 ? 1 : - 1, x = rand( 0.1, Math.max( entry, 1.7 ) );
				const f = fingers( x * s, clock * 0.4 ), e = ( 0.45 + 0.55 * f ) * ( 0.55 + 0.45 * left );
				const out = ( 2.1 + 3.6 * k ) * e * rand( 0.85, 1.1 ), up = ( 1.5 + 4.6 * k ) * e * rand( 0.7, 1.1 );
				const r = Math.random();
				if ( r < 0.5 ) throwWater( x, s, out, up, 0.8, dt, { cell: WISP, size: rand( 0.14, 0.3 ), stretch: 0.07, life: rand( 0.45, 0.85 ), alpha: 0.75, grow: 0.5 } );
				else if ( r < 0.94 ) throwWater( x, s, out * 1.12, up * 1.15, 0.8, dt, { cell: CLUMP, size: rand( 0.14, 0.34 ), stretch: 0.03, life: rand( 0.6, 1.15 ), alpha: 0.9, grow: 0.45 } );
				else if ( k > 0.35 ) throwWater( x, s, out * 0.6, up * 0.7, 0.65, dt, { cell: MIST, size: rand( 0.5, 0.9 ), stretch: 0, life: rand( 0.9, 1.5 ), alpha: 0.16 * k, grow: 1.1 } );

			}

		}

		// running spray: a thin sheet peeling off where the waterline meets the hull, surging as the bow digs in
		const push = THREE.MathUtils.smoothstep( speed, 4, 11 );
		if ( push > 0 && entry > - 0.6 ) {

			const dig = THREE.MathUtils.clamp( 0.45 + bowMean( body.closing ) * 0.35, 0.15, 1.5 );
			sprayDebt += 170 * push * dig * dt;
			for ( ; sprayDebt >= 1; sprayDebt -- ) {

				const s = Math.random() < 0.5 ? 1 : - 1, x = entry - Math.random() * Math.random() * 1.5;
				const f = fingers( x * s + 4, clock ), out = speed * rand( 0.16, 0.28 ) * ( 0.6 + 0.4 * f ), up = speed * rand( 0.07, 0.16 ) * ( 0.4 + 0.6 * f ) * ( 0.7 + 0.4 * dig );
				if ( Math.random() < 0.6 ) throwWater( x, s, out, up, 0.7, dt, { cell: WISP, size: rand( 0.08, 0.18 ), stretch: 0.06, life: rand( 0.3, 0.55 ), alpha: 0.6, grow: 0.35 } );
				else throwWater( x, s, out * 1.1, up * 1.2, 0.7, dt, { cell: CLUMP, size: rand( 0.08, 0.2 ), stretch: 0.02, life: rand( 0.35, 0.7 ), alpha: 0.7, grow: 0.3 } );

			}

		} else sprayDebt = 0;
		return { entry, push };

	}

	// Paint this frame's foam. The foam map is stored on the undisplaced sea (it rides the waves), so the
	// waves' sideways shift under the boat is taken off first; otherwise foam lands up to a metre away.
	const strokes = foam.sources.map( () => null );
	function paint( n, x, z, probe, radius, strength ) {

		const { seg, shape } = foam.sources[ n ], w = toWorld( x, 0, z ), i = body.base + probe;
		const px = w.x - probes.displacementX( i ), pz = w.z - probes.displacementZ( i );
		const last = strokes[ n ];
		const jump = ! last || Math.hypot( px - last.x, pz - last.z ) > 3;
		seg.value.set( jump ? px : last.x, jump ? pz : last.z, px, pz );
		strokes[ n ] = { x: px, z: pz };
		shape.value.set( radius, strength, 0, 0 );

	}

	// ------------------------------------------------------------ input
	const keys = { KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right' };
	const onKey = ( down ) => ( e ) => {

		const k = keys[ e.code ];
		if ( ! k || ! state.driving ) return;
		if ( e.target && ( e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' ) ) return;
		state.input[ k ] = down;
		e.preventDefault();
		if ( down ) sound.start();

	};
	addEventListener( 'keydown', onKey( true ) );
	addEventListener( 'keyup', onKey( false ) );
	addEventListener( 'blur', () => Object.keys( state.input ).forEach( ( k ) => state.input[ k ] = false ) );

	// touch buttons, shown while driving
	const pad = document.createElement( 'div' );
	pad.className = 'boatpad';
	pad.innerHTML = `<div class="grp"><button data-k="left" aria-label="Steer left">◀</button><button data-k="right" aria-label="Steer right">▶</button></div>
		<div class="grp"><button data-k="down" aria-label="Reverse">▼</button><button data-k="up" aria-label="Throttle">▲</button></div>`;
	document.body.appendChild( pad );
	pad.querySelectorAll( 'button' ).forEach( ( b ) => {

		const k = b.dataset.k;
		const set = ( v ) => ( e ) => { e.preventDefault(); state.input[ k ] = v; b.classList.toggle( 'on', v ); if ( v ) sound.start(); };
		b.addEventListener( 'pointerdown', set( true ) );
		for ( const ev of [ 'pointerup', 'pointercancel', 'pointerleave' ] ) b.addEventListener( ev, set( false ) );

	} );

	return {
		body, object: group, state, sound, slam,
		setDriving( v ) {

			state.driving = v;
			pad.classList.toggle( 'show', v );
			if ( ! v ) Object.keys( state.input ).forEach( ( k ) => state.input[ k ] = false );

		},
		update( dt ) {

			const i = state.input;
			const tIn = ( i.up ? 1 : 0 ) - ( i.down ? 1 : 0 );
			const sIn = ( i.right ? 1 : 0 ) - ( i.left ? 1 : 0 );
			state.throttle += ( tIn - state.throttle ) * Math.min( 1, dt * ( tIn ? 1.6 : 2.5 ) );
			state.steer += ( sIn - state.steer ) * Math.min( 1, dt * 4 );
			if ( motor ) motor.rotation.y = - state.steer * 0.45;

			const wetStern = STERN.reduce( ( a, i ) => a + body.submerged[ i ], 0 ) / STERN.length;
			sound.update( { throttle: state.throttle, speed: state.speed, propWet: Math.min( 1, wetStern * 7 ), driving: state.driving } );
			if ( ! probes.ready || body.seenVersion < 0 ) return;

			detectSlam( dt );
			let run = { entry: 1, push: 0 };
			if ( spray ) run = emitSpray( dt );

			// foam: propeller wash, a line down each side of the hull, and the water flattened by a landing
			const sp = Math.abs( state.speed );
			const wash = Math.min( 1, Math.abs( state.throttle ) * 0.5 + sp * 0.035 ) * Math.min( 1, wetStern * 4 );
			paint( 0, - L / 2 - 0.35, 0, 7, 0.5 + sp * 0.025, wash );
			const x = THREE.MathUtils.clamp( run.entry - 0.9, - 2, 1.2 ), rail = halfWidth( x ) + 0.2 + sp * 0.025;
			paint( 1, x, rail, 3, 0.36, run.push * 0.62 );
			paint( 2, x, - rail, 4, 0.36, run.push * 0.62 );
			const since = slam.age, fade = Math.max( 0, 1 - since / 0.45 ), reach = halfWidth( 0.8 ) + 0.25 + since * ( 1 + 2.4 * slam.strength );
			paint( 3, 0.9, reach, 1, 0.45 + 0.45 * slam.strength, fade * ( 0.35 + 0.65 * slam.strength ) );
			paint( 4, 0.9, - reach, 2, 0.45 + 0.45 * slam.strength, fade * ( 0.35 + 0.65 * slam.strength ) );

		},
		// hand the hull pose and speed to the water shader (hull cut-out, bow wave, Kelvin wake)
		writeWake( u ) {

			const f = V( 1, 0, 0 ).applyQuaternion( group.quaternion );
			const fl = Math.hypot( f.x, f.z ) || 1;
			// the wake is evaluated on the undisplaced sea, so take off the waves' sideways shift here too
			const ds = probes.ready ? [ 3, 4 ].map( ( i ) => body.base + i ) : [];
			const ox = ds.reduce( ( a, i ) => a + probes.displacementX( i ) / 2, 0 ), oz = ds.reduce( ( a, i ) => a + probes.displacementZ( i ) / 2, 0 );
			u.boatPos.value.set( group.position.x - ox, group.position.z - oz );
			u.boatFwd.value.set( f.x / fl, f.z / fl );
			u.boatSpeed.value = Math.max( state.speed, 0 );
			group.updateMatrixWorld();
			u.boatInverse.value.copy( group.matrixWorld ).invert();
			// where the water shader must not draw: inside the hull, below the gunwale
			if ( model ) { u.hull.value.set( - 2.0, 1.4, 0.6, 0.68 ); u.hullTop.value = 0.6; u.hullTaper.value = 0.6; } // only under the open cockpit, well inside the hull walls
			else { u.hull.value.set( - 2.72, 2.68, 0.4, 1.03 ); u.hullTop.value = 0.48; u.hullTaper.value = 0.9; }

		},
		reset() {

			group.position.copy( spawn );
			group.quaternion.setFromEuler( new THREE.Euler( 0, heading, 0 ) );
			body.velocity.set( 0, 0, 0 );
			body.angular.set( 0, 0, 0 );
			body.seenVersion = - 1;

		},
	};

}
