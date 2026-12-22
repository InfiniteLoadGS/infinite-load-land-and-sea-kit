// GPU buoyancy probes with asynchronous readback, and a small rigid-body integrator for floating objects.
//
// Every frame the CPU writes the world xz of each probe into a storage buffer; a compute pass finds the
// surface at that point (inverting the horizontal displacement by fixed-point iteration) and writes
// (height, Dx, Dz, 0). The result is read back without stalling: a new readback only starts when the
// previous one has finished, so data is one or two frames old, which is invisible at wave time scales.

import * as THREE from 'three/webgpu';
import { Fn, vec4, instancedArray, instanceIndex, int } from 'three/tsl';

export class BuoyancyProbes {

	constructor( renderer, sampler, capacity = 256 ) {

		this.renderer = renderer;
		this.capacity = capacity;
		this.positions = new Float32Array( capacity * 4 );
		this.input = instancedArray( this.positions, 'vec4' );
		this.output = instancedArray( capacity, 'vec4' );
		this.results = new Float32Array( capacity * 4 );
		this.count = 0;
		this.pending = false;
		this.frame = 0;
		this.latency = 0;
		this.prev = new Float32Array( capacity * 4 );
		this.now = 0; this.tLatest = 0; this.tPrev = 0;

		this.kernel = Fn( () => {

			const p = this.input.element( instanceIndex );
			const s = sampler.heightAt( p.xy, 4 );
			this.output.element( instanceIndex ).assign( vec4( s.y, s.x, s.z, 0 ) );

		} )().compute( capacity );
		this.kernel.name = 'ocean.buoyancyProbes';

	}

	// reserve n probes, returns their first index
	allocate( n ) {

		const i = this.count;
		if ( i + n > this.capacity ) throw new Error( 'Out of buoyancy probes' );
		this.count += n;
		return i;

	}

	set( i, x, z ) {

		this.positions[ i * 4 ] = x;
		this.positions[ i * 4 + 1 ] = z;

	}

	// Surface height at probe i, extrapolated to now. The readback is a frame or more old; the change
	// between the last two readbacks (seen along the probe's own path, so it includes the body's motion)
	// predicts where the water is now, which keeps a fast boat in step with the waves you see.
	height( i ) {

		const h = this.results[ i * 4 ];
		const span = this.tLatest - this.tPrev;
		if ( ! ( span > 1e-4 && span < 0.5 ) ) return h;
		const rate = ( h - this.prev[ i * 4 ] ) / span;
		const age = Math.min( this.now - this.tLatest, 0.25 );
		return h + THREE.MathUtils.clamp( rate * age, - 0.6, 0.6 );

	}
	// how fast the surface rises under probe i, along the probe's own path (m/s)
	rate( i ) {

		const span = this.tLatest - this.tPrev;
		return span > 1e-4 && span < 0.5 ? ( this.results[ i * 4 ] - this.prev[ i * 4 ] ) / span : 0;

	}
	displacementX( i ) { return this.results[ i * 4 + 1 ]; }
	displacementZ( i ) { return this.results[ i * 4 + 2 ]; }

	update( time = performance.now() / 1000 ) {

		this.now = time;

		this.frame ++;
		if ( this.pending ) return;
		const attr = this.input.value;
		attr.array.set( this.positions );
		attr.needsUpdate = true;
		this.renderer.compute( this.kernel );
		this.pending = true;
		const started = this.frame;
		const dispatched = time;
		this.renderer.getArrayBufferAsync( this.output.value ).then( ( buf ) => {

			this.prev.set( this.results );
			this.results.set( new Float32Array( buf ) );
			this.tPrev = this.tLatest;
			this.tLatest = dispatched;
			this.latency = this.frame - started;
			this.pending = false;
			this.ready = true;
			this.version = ( this.version || 0 ) + 1;

		} ).catch( ( e ) => {

			console.error( 'Buoyancy readback failed', e );
			this.pending = false;

		} );

	}

}

// A rigid body floated by point probes. Each probe stands for a small volume; the submerged
// fraction of that volume pushes up (Archimedes) and drag opposes motion relative to the water,
// whose orbital velocity comes from how the surface displacement changes between readbacks.
export class FloatingBody {

	/**
	 * @param {THREE.Object3D} object
	 * @param {object} o  mass (kg), size (Vector3 box used for inertia), points (local probe offsets),
	 *                    volume (m³ total displaced when fully under), anchor (Vector3|null), drag
	 */
	constructor( probes, object, { mass, size, points, volume, anchor = null, anchorStiffness = 0, drag = 1.2, angularDrag = 0.6, draft = 0.5, damping = 0.5, followSurface = false, maxSpeed = 8 } ) {

		this.probes = probes;
		this.object = object;
		this.mass = mass;
		this.points = points;
		this.volumePerPoint = volume / points.length;
		this.draft = draft; // vertical extent each probe represents (m)
		this.base = probes.allocate( points.length );
		this.velocity = new THREE.Vector3();
		this.angular = new THREE.Vector3();
		this.anchor = anchor;
		this.anchorStiffness = anchorStiffness;
		this.drag = drag;
		this.angularDrag = angularDrag;
		// Heave damping. A floating body loses energy mostly by radiating waves; model it as a damper
		// sized for a damping ratio ζ on the buoyancy spring k = ρ g V / draft.
		const k = 1025 * 9.81 * volume / draft;
		this.heaveDamping = 2 * damping * Math.sqrt( k * mass );
		const s = size;
		this.invInertia = new THREE.Vector3(
			12 / ( mass * ( s.y * s.y + s.z * s.z ) ),
			12 / ( mass * ( s.x * s.x + s.z * s.z ) ),
			12 / ( mass * ( s.x * s.x + s.y * s.y ) ) );
		this.prevDisp = points.map( () => new THREE.Vector2() );
		this.waterVel = points.map( () => new THREE.Vector3() );
		this.world = points.map( () => new THREE.Vector3() );
		this.submerged = points.map( () => 0 );
		this.maxSpeed = maxSpeed; // m/s, a safety limit
		this.followSurface = followSurface; // damp heave relative to the moving surface (hulls), not to still water
		this.waterRise = points.map( () => 0 ); // smoothed m/s
		this.closing = points.map( () => 0 ); // how fast hull and water approach each other at each point, m/s
		this.extraForces = null; // optional ( force, torque, dt, body ) => void, e.g. engine and rudder
		this.seenVersion = - 1;
		this.sinceReadback = 0;

	}

	update( dt ) {

		const P = this.probes, o = this.object;
		if ( ! P.ready || ( this.seenVersion === - 1 && P.version < 2 ) ) {

			// no surface data yet: just register where to probe and hold still
			this.points.forEach( ( lp, i ) => {

				const w = this.world[ i ].copy( lp ).applyQuaternion( o.quaternion ).add( o.position );
				P.set( this.base + i, w.x, w.z );

			} );
			return;

		}
		const force = new THREE.Vector3( 0, - 9.81 * this.mass, 0 );
		const torque = new THREE.Vector3();
		const rel = new THREE.Vector3(), pv = new THREE.Vector3(), f = new THREE.Vector3();
		const rho = 1025, g = 9.81;
		if ( this.seenVersion === - 1 && P.ready && P.version >= 2 ) { // version 1 may predate our probe positions

			// first surface data: drop the body in at its floating height instead of letting it spring out of the water
			const sEq = THREE.MathUtils.clamp( this.mass / ( rho * this.volumePerPoint * this.points.length ), 0, 1 );
			let h = 0, ly = 0;
			this.points.forEach( ( lp, i ) => { h += P.height( this.base + i ); ly += lp.y; } );
			h /= this.points.length; ly /= this.points.length;
			o.position.y = h - ( sEq - 0.5 ) * this.draft - ly;
			this.velocity.set( 0, 0, 0 );
			this.angular.set( 0, 0, 0 );

		}
		// a new readback arrived: water velocity = change in surface displacement / time between readbacks
		this.sinceReadback += dt;
		const fresh = P.ready && P.version !== this.seenVersion;
		const first = this.seenVersion === - 1;

		this.points.forEach( ( lp, i ) => {

			const w = this.world[ i ].copy( lp ).applyQuaternion( o.quaternion ).add( o.position );
			P.set( this.base + i, w.x, w.z ); // probe for the next readback
			if ( ! P.ready ) return;

			const h = P.height( this.base + i );
			const dx = P.displacementX( this.base + i ), dz = P.displacementZ( this.base + i );
			const sub = THREE.MathUtils.clamp( ( h - w.y ) / this.draft + 0.5, 0, 1 );
			this.submerged[ i ] = sub;
			rel.subVectors( w, o.position );
			pv.crossVectors( this.angular, rel ).add( this.velocity ); // velocity of this point

			// horizontal orbital velocity of the water at this probe (what makes things drift and circle)
			const wv = this.waterVel[ i ];
			if ( fresh ) {

				if ( ! first ) wv.set( ( dx - this.prevDisp[ i ].x ) / this.sinceReadback, 0, ( dz - this.prevDisp[ i ].y ) / this.sinceReadback ).clampLength( 0, 6 );
				this.prevDisp[ i ].set( dx, dz );
				const rise = first ? 0 : THREE.MathUtils.clamp( P.rate( this.base + i ), - 7, 7 );
				this.waterRise[ i ] += ( rise - this.waterRise[ i ] ) * ( 1 - Math.exp( - this.sinceReadback / 0.04 ) );

			}

			f.set( 0, rho * g * this.volumePerPoint * sub, 0 );
			this.closing[ i ] = this.waterRise[ i ] - pv.y;
			const relV = pv.clone().sub( wv );
			if ( this.followSurface ) relV.y -= this.waterRise[ i ];
			f.addScaledVector( relV, - this.drag * this.mass / this.points.length * sub );
			f.y -= relV.y * this.heaveDamping / this.points.length * Math.min( sub * 3, 1 );
			force.add( f );
			torque.add( rel.clone().cross( f ) );

		} );
		if ( fresh ) {

			this.seenVersion = P.version;
			this.sinceReadback = 0;

		}

		if ( this.extraForces ) this.extraForces( force, torque, dt, this );

		if ( this.anchor ) {

			const d = new THREE.Vector3( this.anchor.x - o.position.x, 0, this.anchor.z - o.position.z );
			force.addScaledVector( d, this.anchorStiffness * this.mass );
			force.addScaledVector( new THREE.Vector3( this.velocity.x, 0, this.velocity.z ), - 0.5 * this.mass );

		}

		// integrate (semi-implicit Euler, world-space inertia approximated as the body-space diagonal)
		this.velocity.addScaledVector( force, dt / this.mass );
		const q = o.quaternion;
		const tLocal = torque.clone().applyQuaternion( q.clone().invert() ).multiply( this.invInertia );
		this.angular.add( tLocal.applyQuaternion( q ).multiplyScalar( dt ) );
		this.angular.multiplyScalar( Math.exp( - this.angularDrag * dt ) );
		this.velocity.clampLength( 0, this.maxSpeed );
		this.angular.clampLength( 0, 6 );

		o.position.addScaledVector( this.velocity, dt );
		const ang = this.angular.length();
		if ( ang > 1e-6 ) {

			const dq = new THREE.Quaternion().setFromAxisAngle( this.angular.clone().divideScalar( ang ), ang * dt );
			q.premultiply( dq ).normalize();

		}

	}

}
