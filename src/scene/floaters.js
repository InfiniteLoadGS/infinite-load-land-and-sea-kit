// Things that float: navigation buoys (anchored), cargo crates, a lifebuoy and a dinghy.
// Each is a FloatingBody driven by GPU probes, so it rides the same waves you see.

import * as THREE from 'three/webgpu';
import { FloatingBody } from '../ocean/buoyancy.js';

const V = ( x, y, z ) => new THREE.Vector3( x, y, z );

function labelTexture( lines, bg = '#9a6b3c', fg = '#2b1a0c' ) {

	const c = document.createElement( 'canvas' );
	c.width = c.height = 256;
	const g = c.getContext( '2d' );
	g.fillStyle = bg; g.fillRect( 0, 0, 256, 256 );
	// planks
	g.strokeStyle = 'rgba(40,20,5,0.45)'; g.lineWidth = 4;
	for ( let y = 0; y <= 256; y += 64 ) { g.beginPath(); g.moveTo( 0, y ); g.lineTo( 256, y ); g.stroke(); }
	g.lineWidth = 14; g.strokeRect( 7, 7, 242, 242 );
	g.fillStyle = fg; g.textAlign = 'center'; g.font = 'bold 26px sans-serif';
	lines.forEach( ( l, i ) => g.fillText( l, 128, 110 + i * 34 - ( lines.length - 1 ) * 17 ) );
	const t = new THREE.CanvasTexture( c );
	t.colorSpace = THREE.SRGBColorSpace;
	t.anisotropy = 4;
	return t;

}

function buoy( color ) {

	const g = new THREE.Group();
	const paint = new THREE.MeshStandardNodeMaterial( { color, roughness: 0.45 } );
	const black = new THREE.MeshStandardNodeMaterial( { color: 0x1c1c1c, roughness: 0.6 } );
	const body = new THREE.Mesh( new THREE.CylinderGeometry( 0.62, 0.5, 1.5, 24 ), paint );
	body.position.y = - 0.1;
	const band = new THREE.Mesh( new THREE.CylinderGeometry( 0.635, 0.6, 0.25, 24 ), black );
	band.position.y = 0.2;
	const mast = new THREE.Mesh( new THREE.CylinderGeometry( 0.06, 0.06, 1.4, 8 ), black );
	mast.position.y = 1.3;
	const top = new THREE.Mesh( new THREE.ConeGeometry( 0.28, 0.5, 16 ), paint );
	top.position.y = 2.15;
	const lamp = new THREE.Mesh( new THREE.SphereGeometry( 0.11, 12, 8 ), new THREE.MeshStandardNodeMaterial( { color: 0x111111, emissive: color, emissiveIntensity: 4 } ) );
	lamp.position.y = 1.95;
	g.add( body, band, mast, top, lamp );
	return g;

}

function crate( lines ) {

	const mat = new THREE.MeshStandardNodeMaterial( { map: labelTexture( lines ), roughness: 0.85 } );
	return new THREE.Mesh( new THREE.BoxGeometry( 1, 1, 1 ), mat );

}

function lifebuoy() {

	const c = document.createElement( 'canvas' );
	c.width = 256; c.height = 32;
	const g = c.getContext( '2d' );
	for ( let i = 0; i < 8; i ++ ) { g.fillStyle = i % 2 ? '#f4f1ea' : '#e2401c'; g.fillRect( i * 32, 0, 32, 32 ); }
	const t = new THREE.CanvasTexture( c );
	t.colorSpace = THREE.SRGBColorSpace;
	const m = new THREE.Mesh( new THREE.TorusGeometry( 0.38, 0.11, 14, 40 ), new THREE.MeshStandardNodeMaterial( { map: t, roughness: 0.5 } ) );
	m.rotation.x = Math.PI / 2;
	const g2 = new THREE.Group();
	g2.add( m );
	return g2;

}

function dinghy() {

	// a small boat: a box hull pinched to a bow and rounded underneath
	const geo = new THREE.BoxGeometry( 3.2, 0.7, 1.4, 16, 4, 6 );
	const p = geo.attributes.position;
	for ( let i = 0; i < p.count; i ++ ) {

		let x = p.getX( i ), y = p.getY( i ), z = p.getZ( i );
		const bow = THREE.MathUtils.smoothstep( x, 0.2, 1.6 );
		z *= 1 - bow * 0.92;
		const keel = THREE.MathUtils.smoothstep( - y, 0, 0.35 );
		z *= 1 - keel * 0.35;
		y += bow * 0.18 * ( y + 0.35 ); // bow rises
		p.setXYZ( i, x, y, z );

	}
	geo.computeVertexNormals();
	const hull = new THREE.Mesh( geo, new THREE.MeshStandardNodeMaterial( { color: 0xe9e4d8, roughness: 0.5 } ) );
	const trim = new THREE.Mesh( new THREE.BoxGeometry( 2.2, 0.06, 1.25 ), new THREE.MeshStandardNodeMaterial( { color: 0x1f4e79, roughness: 0.6 } ) );
	trim.position.set( - 0.4, 0.36, 0 );
	const inside = new THREE.Mesh( new THREE.BoxGeometry( 2.3, 0.05, 1.05 ), new THREE.MeshStandardNodeMaterial( { color: 0x8a6a45, roughness: 0.9 } ) );
	inside.position.set( - 0.35, 0.05, 0 );
	const seat = new THREE.Mesh( new THREE.BoxGeometry( 0.35, 0.06, 1.15 ), new THREE.MeshStandardNodeMaterial( { color: 0x8a6a45, roughness: 0.9 } ) );
	seat.position.set( 0, 0.2, 0 );
	const g = new THREE.Group();
	g.add( hull, trim, inside, seat );
	return g;

}

export function createFloaters( scene, probes, origin ) {

	const bodies = [];
	const add = ( object, pos, rotY, opts ) => {

		object.position.copy( pos );
		object.rotation.y = rotY;
		object.traverse( ( o ) => { o.castShadow = true; } );
		scene.add( object );
		const b = new FloatingBody( probes, object, opts );
		b.spawn = pos.clone();
		b.spawnRot = rotY;
		bodies.push( b );
		return b;

	};

	const ring = ( r, y, n ) => Array.from( { length: n }, ( _, i ) => V( Math.cos( i / n * Math.PI * 2 ) * r, y, Math.sin( i / n * Math.PI * 2 ) * r ) );
	const o = origin;

	// navigation buoys on anchor chains (springs): red and green channel markers, a yellow special mark
	const buoyOpts = { mass: 260, size: V( 1.2, 2.4, 1.2 ), points: [ ...ring( 0.5, - 0.25, 4 ), V( 0, - 0.7, 0 ) ], volume: 0.55, draft: 0.9, anchorStiffness: 0.25, drag: 1.6, angularDrag: 1.2 };
	add( buoy( 0xc8231b ), V( o.x + 26, 0, o.z - 38 ), 0, { ...buoyOpts, anchor: V( o.x + 26, 0, o.z - 38 ) } );
	add( buoy( 0x1f8a3a ), V( o.x - 14, 0, o.z - 62 ), 0, { ...buoyOpts, anchor: V( o.x - 14, 0, o.z - 62 ) } );
	add( buoy( 0xe3b51b ), V( o.x + 62, 0, o.z - 95 ), 0, { ...buoyOpts, anchor: V( o.x + 62, 0, o.z - 95 ) } );

	// crates (free drifting, weak tether so they stay in the demo area)
	const crateOpts = { mass: 320, size: V( 1, 1, 1 ), points: [ V( 0.35, 0, 0.35 ), V( - 0.35, 0, 0.35 ), V( 0.35, 0, - 0.35 ), V( - 0.35, 0, - 0.35 ) ], volume: 1, draft: 1, anchorStiffness: 0.01, drag: 1.1, angularDrag: 0.8 };
	const labels = [ [ 'ASSETS', '(UNSORTED)' ], [ 'FRAGILE', 'THIS SIDE', 'DOWN' ], [ 'MISC', 'PROPS v2' ], [ 'NOT A', 'BUOY' ] ];
	labels.forEach( ( l, i ) => {

		const p = V( o.x + 8 + i * 5.5, 0, o.z - 20 - ( i % 2 ) * 6 );
		add( crate( l ), p, i * 0.7, { ...crateOpts, anchor: p.clone() } );

	} );

	const lb = V( o.x - 4, 0, o.z - 16 );
	add( lifebuoy(), lb, 0, { mass: 2.5, size: V( 1, 0.22, 1 ), points: ring( 0.38, 0, 4 ), volume: 0.045, draft: 0.22, anchor: lb.clone(), anchorStiffness: 0.02, drag: 2.5, angularDrag: 2 } );

	const db = V( o.x + 16, 0, o.z - 26 );
	add( dinghy(), db, 0.9, { mass: 140, size: V( 3.2, 0.7, 1.4 ), points: [ V( 1.1, - 0.1, 0 ), V( 0.3, - 0.1, 0.45 ), V( 0.3, - 0.1, - 0.45 ), V( - 1.2, - 0.1, 0.5 ), V( - 1.2, - 0.1, - 0.5 ), V( - 0.45, - 0.1, 0 ) ], volume: 1.6, draft: 0.7, anchor: db.clone(), anchorStiffness: 0.015, drag: 1.4, angularDrag: 1.5 } );

	return {
		bodies,
		update( dt ) {

			const steps = 2;
			for ( let s = 0; s < steps; s ++ ) for ( const b of bodies ) b.update( dt / steps );

		},
		reset() {

			for ( const b of bodies ) {

				b.object.position.copy( b.spawn );
				b.object.quaternion.setFromEuler( new THREE.Euler( 0, b.spawnRot, 0 ) );
				b.velocity.set( 0, 0, 0 );
				b.angular.set( 0, 0, 0 );

			}

		}
	};

}
