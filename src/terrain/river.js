// Streams and rivers. The channels are cut into the land by the tile generator (clipmap.js), which also stores how deep the
// water stands. Here that water gets a surface: the terrain's own tiles, lifted by the depth, so it uses the same detail
// levels and morphing and always meets the banks exactly. Where the ground is dry the surface runs underneath it.
//
// The current is the downhill direction of the water level. Ripples are carried along by it in two overlapping phases (each
// one fades out before it is stretched too far), run faster where the bed is steeper, and break into white water on rapids,
// in the shallows and around boulders.

import * as THREE from 'three/webgpu';
import { Fn, If, Discard, float, vec2, vec3, vec4, uniform, property, varying, texture, positionWorld, cameraPosition, cameraViewMatrix, time,
	abs, cos, dot, exp, floor, fract, length, max, min, mix, normalize, pow, saturate, select, sin, smoothstep, sqrt } from 'three/tsl';
import { simplex } from './noise.js';
import { forestDensity, beachTop, FLOOD } from './material.js';

export function createRivers( terrain, { water = null } = {} ) {

	const { clip, lod, region, uniforms: tu } = terrain;
	const u = {
		speed: uniform( 1 ), foam: uniform( 1 ), ripples: uniform( 1 ), clarity: uniform( 1 ),
		shallow: uniform( new THREE.Color( '#4f6a55' ) ), deep: uniform( new THREE.Color( '#17332f' ) ),
	};
	const m = new THREE.MeshPhysicalNodeMaterial( { transparent: true, depthWrite: false, metalness: 0, roughness: 0.08, ior: 1.333 } );
	m.name = 'Rivers';
	// high water after rain: the whole surface rises, and finds its own new edge on the banks
	const rise = ( d ) => d.add( tu.flood.mul( FLOOD ).mul( smoothstep( - 2.2, - 0.6, d ) ) ), depthAt = ( xz, lv ) => rise( clip.fetch( clip.attr, xz, lv ).w );
	const p = lod.createPositionNode( depthAt ).toVar();
	const vFlow = varying( region.riverSlope( p.xz ), 'vRiverFlow' ), vWet = varying( clip.sample( clip.attr, p.xz ).w, 'vRiverWet' );
	m.positionNode = p;

	const outN = property( 'vec3', 'rNormal' ), outF = property( 'float', 'rFoam' ), outS = property( 'float', 'rSun' ), outA = property( 'float', 'rSky' );
	m.colorNode = Fn( () => {

		vWet.lessThan( - 3 ).discard();
		const P = positionWorld.toVar(), view = cameraPosition.sub( P ).toVar(), dist = length( view ).toVar(), V = view.div( dist ).toVar();
		const lv = clip.levelAt( P.xz ).toVar();
		const depth = rise( clip.sampleSmooth( clip.attr, P.xz, lv ).w ).toVar(), li = clip.sampleSmooth( clip.light, P.xz, lv ).toVar();
		const slope = length( vFlow ).toVar(), dir = vFlow.negate().div( max( slope, 1e-4 ) ).toVar();
		const rapid = smoothstep( 0.05, 0.34, slope ).toVar();
		const speed = sqrt( slope ).mul( 5 ).add( 0.35 ).min( 3.4 ).mul( smoothstep( - 0.05, 0.35, depth ).mul( 0.6 ).add( 0.4 ) ).mul( u.speed ).mul( tu.flood.mul( 0.45 ).add( 1 ) ).toVar(); // slower along the banks

		// two phases of the same ripples, half a cycle apart
		const LIFE = 1.7, ph = time.div( LIFE );
		const g = vec2( 0 ).toVar(), tex = float( 0 ).toVar();
		const fine = smoothstep( 70, 18, dist ).toVar();
		for ( const o of [ 0, 0.5 ] ) {

			const f = fract( ph.add( o ) ).toVar(), w = abs( f.mul( 2 ).sub( 1 ) ).oneMinus().toVar();
			const q = P.xz.sub( dir.mul( speed.mul( f.sub( 0.5 ).mul( LIFE ) ) ) ).add( floor( ph.add( o ) ).mul( 7.31 ).add( o * 13 ) ).toVar();
			const a = simplex( q.div( 1.15 ), 31 ).toVar(), b = simplex( q.div( 0.37 ), 32 ).toVar(), c = simplex( q.div( 0.12 ), 34 ).x.mul( fine );
			g.addAssign( a.yz.mul( 0.075 ).add( b.yz.mul( fine ).mul( 0.05 ) ).mul( w ) );
			tex.addAssign( a.x.mul( 0.4 ).add( b.x.mul( 0.4 ) ).add( c.mul( 0.3 ) ).mul( w ) );

		}
		// standing waves over the rough bed of a rapid
		const stand = simplex( P.xz.mul( 0.75 ), 33 ).toVar();
		g.addAssign( stand.yz.mul( rapid ).mul( 0.1 ) );
		g.mulAssign( mix( float( 0.55 ), float( 2 ), rapid ).mul( smoothstep( 0, 0.12, depth ).mul( 0.8 ).add( 0.2 ) ).mul( u.ripples ).mul( smoothstep( 500, 60, dist ).mul( 0.85 ).add( 0.15 ) ) );
		const N = normalize( vec3( vFlow.x.add( g.x ).negate(), 1, vFlow.y.add( g.y ).negate() ) ).toVar();

		const rock = float( 0 ).toVar();
		if ( terrain.contact ) If( dist.lessThan( 70 ), () => { rock.assign( smoothstep( 0.34, 0.02, terrain.contact( P.xz ).x ).mul( smoothstep( 70, 45, dist ) ).mul( smoothstep( 0.02, 0.1, slope ).mul( 0.7 ).add( 0.3 ) ) ); } );
		const edge = smoothstep( 0.14, 0.01, depth ).mul( smoothstep( 0.03, 0.16, slope ).mul( 0.5 ).add( 0.12 ) );
		const churn = rapid.mul( 0.5 ).add( stand.x.mul( rapid ).mul( 0.42 ) );
		const foam = smoothstep( 0, 0.7, tex.mul( 0.95 ).add( max( max( churn, edge ), rock.mul( 0.75 ) ) ).sub( 0.35 ) ).mul( u.foam ).toVar();

		const F = pow( saturate( dot( N, V ) ).oneMinus(), 5 ).mul( 0.96 ).add( 0.04 );
		const path = max( depth, 0 ).div( max( V.y, 0.3 ) );
		const murk = exp( path.mul( tu.flood.mul( 1.6 ).add( 1.15 ).negate() ).div( u.clarity ) ).oneMinus().toVar();
		const alpha = mix( mix( murk.mul( 0.93 ), 1, F ), 0.9, foam ).mul( smoothstep( 0, 0.05, depth ) ).mul( smoothstep( 0.1, 0.7, P.y ) );
		outN.assign( N );
		outF.assign( foam );
		outS.assign( li.x );
		// banks and trees hide most of the sky from a stream, and so from its reflection
		const k = clip.sample( clip.mask, P.xz ).toVar(), s = clip.sample( clip.attr, P.xz ).xy;
		outA.assign( li.y.mul( forestDensity( tu, P.y, min( length( s ), 0.5 ), k.y, k.z, k.x, beachTop( tu, k.w ) ).mul( 0.42 ).oneMinus() ) );
		return vec4( mix( mix( mix( vec3( u.shallow ), vec3( u.deep ), smoothstep( 0.1, 1.2, depth ) ), vec3( 0.14, 0.115, 0.075 ), tu.flood.mul( 0.55 ) ), vec3( 0.7, 0.72, 0.71 ), foam ), alpha );

	} )();
	m.normalNode = normalize( cameraViewMatrix.mul( vec4( outN, 0 ) ).xyz );
	m.roughnessNode = mix( float( 0.07 ), float( 0.75 ), outF );
	m.aoNode = outA;
	m.receivedShadowNode = Fn( ( [ shadow ] ) => shadow.mul( outS ) );
	const mesh = new THREE.Mesh( lod.riverGeometry, m );
	mesh.name = 'Rivers';
	mesh.frustumCulled = false;
	mesh.receiveShadow = true;
	mesh.renderOrder = 5; // after everything solid, before the sea
	mesh.uniforms = u;
	return mesh;

}
