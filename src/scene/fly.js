// Free-fly camera (walking is character.js): drag to look, W A S D to move, Q / E down and up, Shift for speed, wheel to set the pace.
// Never goes underground. On touch screens two buttons move, a drag looks.

import * as THREE from 'three/webgpu';

export class FlyControls {

	constructor( camera, dom, ground ) {

		Object.assign( this, { camera, dom, ground, enabled: false, pace: 1, yaw: 0, pitch: 0 } );
		this.keys = {};
		this.velocity = new THREE.Vector3();
		let id = null, lx = 0, ly = 0;
		dom.addEventListener( 'pointerdown', ( e ) => { if ( ! this.enabled || id !== null ) return; id = e.pointerId; lx = e.clientX; ly = e.clientY; dom.setPointerCapture( id ); } );
		dom.addEventListener( 'pointermove', ( e ) => {

			if ( e.pointerId !== id || ! this.enabled ) return;
			const k = camera.fov / 55 * 0.0032;
			this.yaw += ( e.clientX - lx ) * k; this.pitch = THREE.MathUtils.clamp( this.pitch + ( e.clientY - ly ) * k, - 1.5, 1.5 );
			lx = e.clientX; ly = e.clientY;

		} );
		const up = ( e ) => { if ( e.pointerId === id ) id = null; };
		dom.addEventListener( 'pointerup', up ); dom.addEventListener( 'pointercancel', up );
		dom.addEventListener( 'wheel', ( e ) => { if ( this.enabled ) { e.preventDefault(); this.pace = THREE.MathUtils.clamp( this.pace * Math.exp( - e.deltaY * 0.001 ), 0.1, 20 ); } }, { passive: false } );
		const key = ( v ) => ( e ) => {

			if ( ! this.enabled || ( e.target && /INPUT|SELECT|TEXTAREA/.test( e.target.tagName ) ) ) return;
			this.keys[ e.code ] = v;
			if ( /^(Arrow|Space)/.test( e.code ) ) e.preventDefault();

		};
		addEventListener( 'keydown', key( true ) ); addEventListener( 'keyup', key( false ) );
		addEventListener( 'blur', () => { this.keys = {}; } );

		const pad = this.pad = document.createElement( 'div' );
		pad.className = 'boatpad';
		pad.innerHTML = '<div class="grp"><button data-k="KeyS" aria-label="Back">▼</button><button data-k="KeyW" aria-label="Forward">▲</button></div><div class="grp"><button data-k="KeyQ" aria-label="Down">⤓</button><button data-k="KeyE" aria-label="Up">⤒</button></div>';
		document.body.appendChild( pad );
		pad.querySelectorAll( 'button' ).forEach( ( b ) => {

			const set = ( v ) => ( e ) => { e.preventDefault(); this.keys[ b.dataset.k ] = v; b.classList.toggle( 'on', v ); };
			b.addEventListener( 'pointerdown', set( true ) );
			for ( const ev of [ 'pointerup', 'pointercancel', 'pointerleave' ] ) b.addEventListener( ev, set( false ) );

		} );

	}

	set( mode ) { // 'fly' or null

		this.enabled = !! mode;
		this.pad.classList.toggle( 'show', this.enabled );
		this.keys = {}; this.velocity.set( 0, 0, 0 );
		if ( mode ) { const d = this.camera.getWorldDirection( new THREE.Vector3() ); this.yaw = Math.atan2( - d.x, - d.z ); this.pitch = Math.asin( THREE.MathUtils.clamp( d.y, - 1, 1 ) ); }

	}

	update( dt ) {

		if ( ! this.enabled ) return;
		const k = this.keys, c = this.camera;
		c.quaternion.setFromEuler( new THREE.Euler( this.pitch, this.yaw, 0, 'YXZ' ) );
		const on = ( ...a ) => a.some( ( x ) => k[ x ] ) ? 1 : 0;
		const want = new THREE.Vector3( on( 'KeyD', 'ArrowRight' ) - on( 'KeyA', 'ArrowLeft' ), 0, on( 'KeyS', 'ArrowDown' ) - on( 'KeyW', 'ArrowUp' ) );
		const g = this.ground( c.position.x, c.position.z ), floor = Math.max( g, - 1.2 );
		want.applyQuaternion( c.quaternion ); want.y += on( 'KeyE', 'Space' ) - on( 'KeyQ', 'KeyC' );
		// fly faster the higher you are, so crossing a range and inspecting a pebble both feel right
		const speed = THREE.MathUtils.clamp( ( c.position.y - floor ) * 0.8, 6, 260 ) * this.pace * ( on( 'ShiftLeft', 'ShiftRight' ) ? 4 : 1 );
		if ( want.lengthSq() > 1 ) want.normalize();
		this.velocity.lerp( want.multiplyScalar( speed ), 1 - Math.exp( - dt * 6 ) );
		c.position.addScaledVector( this.velocity, dt );

	}

}
