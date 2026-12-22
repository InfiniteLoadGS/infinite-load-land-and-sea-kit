// Mist and sun shafts: a short march along each view ray through the air near the ground.
//
//   mist    lies in a layer that follows the land. It gathers where `ground.mist( xz )` says (hollows, rivers, the shore), is thickest
//           around dawn, and burns off. It is lit by the sun where the sun reaches it, and by the sky everywhere
//   shafts  a trace of dust everywhere, seen only where light gets through. At each step the march asks three things that already exist
//           whether the sun is visible there: the shadow map (trees, boulders), the terrain's own shadows, and the cloud shadows
//
// Cost: `steps` samples per pixel at a quarter of the screen's width and height, then a depth-aware blur on the way up, so mist does
// not bleed over the edges of trees. With both turned off the pass is skipped.
//
// `ground` is optional and any part may be missing: { height( xz ), mist( xz ), sun( xz ) }, TSL functions.

import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, float, int, vec2, vec3, vec4, ivec2, uniform, screenUV, screenCoordinate, rtt, texture, textureLoad, textureSize, exp, dot, fract, length, max, min, mix, normalize, pow, saturate, select, smoothstep, abs } from 'three/tsl';

export function createAir( { atmosphere, clouds, light, ground = {}, depthNode, quality = 'high' } ) {

	const steps = { low: 10, medium: 14, high: 22 }[ quality ];
	const u = {
		mist: uniform( 0 ), mistHeight: uniform( 9 ), shafts: uniform( 1 ), dust: uniform( 1 ), far: uniform( 2600 ),
		sunDir: uniform( new THREE.Vector3( 0, 1, 0 ) ), sunColor: uniform( new THREE.Color() ), night: clouds.u.night, shadow: uniform( new THREE.Matrix4() ), hasShadow: uniform( 0 ),
		inv: uniform( new THREE.Matrix4() ), world: uniform( new THREE.Matrix4() ), cam: uniform( new THREE.Vector3() ), time: uniform( 0 ), skyDim: uniform( 1 ), drift: uniform( new THREE.Vector2() ),
	};
	const worldAt = ( uv, z ) => { const q = u.inv.mul( vec4( uv.x.mul( 2 ).sub( 1 ), uv.y.mul( - 2 ).add( 1 ), z, 1 ) ); return u.world.mul( vec4( q.xyz.div( q.w ), 1 ) ).xyz; };
	const blank = new THREE.DepthTexture( 1, 1 );
	const shadowNode = texture( blank );
	const treeShade = ( p ) => {

		const q = u.shadow.mul( vec4( p, 1 ) ).xyz.toVar(), inside = abs( q.x.sub( 0.5 ) ).lessThan( 0.49 ).and( abs( q.y.sub( 0.5 ) ).lessThan( 0.49 ) ).and( u.hasShadow.greaterThan( 0 ) );
		const size = u.hasShadow, at = ivec2( vec2( q.x, q.y.oneMinus() ).clamp( 0, 1 ).mul( size.sub( 1 ).max( 0 ) ) ); // hasShadow holds the map's size
		return select( inside.and( textureLoad( shadowNode, at, int( 0 ) ).x.lessThan( q.z.sub( 0.0006 ) ) ), 0, 1 );

	};
	const phase = ( c, g ) => float( ( 1 - g * g ) / ( 4 * Math.PI ) ).div( pow( float( 1 + g * g ).sub( c.mul( 2 * g ) ), 1.5 ) );

	const march = Fn( () => {

		const depth = depthNode.sample( screenUV ).x, end = worldAt( screenUV, depth ).toVar(), v = end.sub( u.cam ).toVar(), D = min( length( v ), u.far ).toVar(), dir = normalize( v ).toVar();
		const c = dot( dir, u.sunDir ).toVar(), pM = phase( c, 0.55 ).mul( 0.7 ).add( 0.3 / ( 4 * Math.PI ) ).toVar(), pD = phase( c, 0.76 ).toVar();
		const sky = atmosphere.sky( normalize( vec3( dir.x, max( dir.y, 0.1 ), dir.z ) ) ).mul( 0.6 ).add( atmosphere.sky( vec3( 0, 1, 0 ) ).mul( 0.5 ) ).mul( u.skyDim ).add( vec3( u.night ) ).toVar();
		const L = vec3( 0 ).toVar(), T = float( 1 ).toVar();
		// a 4×4 ordered pattern: the blur averages exactly one tile of it, so 16 pixels share the work of 16× as many steps
		const c4 = screenCoordinate.xy.floor().mod( 4 ).toVar(), bx = ( a, b ) => { const x = a.mod( 2 ), y = b.mod( 2 ); return x.add( y ).mod( 2 ).mul( 2 ).add( y ); };
		const jitter = bx( c4.x, c4.y ).mul( 4 ).add( bx( c4.x.div( 2 ).floor(), c4.y.div( 2 ).floor() ) ).add( 0.5 ).div( 16 ).toVar(), prev = float( 0 ).toVar();
		If( u.cam.y.greaterThan( - 1 ), () => {

			Loop( { start: int( 0 ), end: int( steps ), type: 'int', condition: '<' }, ( { i } ) => {

				const e = float( i ).add( 1 ).div( steps ), t1 = D.mul( e.mul( e ) ).toVar(), dt = t1.sub( prev ), t = prev.add( dt.mul( jitter ) ).toVar();
				const p = u.cam.add( dir.mul( t ) ).toVar();
				const g = ground.height ? ground.height( p.xz ).max( 0 ).toVar() : float( 0 ), up = p.y.sub( g ).max( 0 ).toVar();
				const vis = clouds.shadowAt( p ).mul( treeShade( p ) ).toVar();
				if ( ground.sun ) vis.mulAssign( mix( ground.sun( p.xz ), 1, smoothstep( 20, 160, up ) ) );
				const m = float( 0 ).toVar();
				If( u.mist.greaterThan( 0.001 ).and( up.lessThan( 80 ) ), () => {

					// wisps: slow, drifting unevenness
					const q = p.xz.add( u.drift ), wisp = texture( clouds.noise.map, q.div( 1700 ) ).level( 0 ).a.mul( texture( clouds.noise.map, q.mul( 1.7 ).add( u.time.mul( 1.3 ) ).div( 900 ) ).level( 0 ).a ).mul( 2.2 );
					m.assign( u.mist.mul( ground.mist ? ground.mist( p.xz ) : float( 1 ) ).mul( exp( up.div( u.mistHeight.mul( wisp.add( 0.35 ) ) ).negate() ) ).mul( wisp.mul( 0.8 ).add( 0.3 ) ).mul( 0.014 ) );

				} );
				const dustHere = u.dust.mul( 0.00016 ).mul( exp( p.y.max( 0 ).div( - 700 ) ) ).mul( exp( t.div( - 90 ) ).mul( 9 ).add( 1 ) ), sig = m.add( 1e-6 ).toVar();
				const sun = vec3( u.sunColor ).mul( vis ).toVar();
				const S = sun.mul( pM ).mul( 2.2 ).add( sky.mul( 0.7 ) ).mul( sig ).add( sun.mul( pD ).mul( dustHere ).mul( u.shafts ) );
				const Ts = exp( sig.mul( dt ).negate() ).toVar();
				L.addAssign( T.mul( S ).mul( Ts.oneMinus().div( sig ) ) );
				T.mulAssign( Ts );
				prev.assign( t1 );

			} );

		} );
		return vec4( L, T );

	} );
	const low = rtt( march(), null, null, { resolutionScale: 0.25, type: THREE.HalfFloatType, depthBuffer: false } );
	low.name = 'air';
	const distAt = ( uv ) => length( worldAt( uv, depthNode.sample( uv ).x ).sub( u.cam ) ).min( u.far );
	const near = ( d, ref ) => exp( abs( d.sub( ref ) ).div( ref.mul( 0.06 ).add( 0.5 ) ).negate() ).add( 1e-3 );
	const soft = rtt( Fn( () => { // one tile of the pattern, skipping pixels at another depth

		const px = vec2( 1 ).div( vec2( textureSize( low, int( 0 ) ) ) ).toVar(), ref = distAt( screenUV ).toVar(), sum = vec4( 0 ).toVar(), w = float( 0 ).toVar();
		for ( let y = - 2; y < 2; y ++ ) for ( let x = - 2; x < 2; x ++ ) { const q = screenUV.add( px.mul( vec2( x, y ) ) ).toVar(), k = near( distAt( q ), ref ).toVar(); sum.addAssign( low.sample( q ).mul( k ) ); w.addAssign( k ); }
		return sum.div( w );

	} )(), null, null, { resolutionScale: 0.25, type: THREE.HalfFloatType, depthBuffer: false } );
	soft.name = 'airSoft';

	return {
		uniforms: u, low,
		/** Adds the air to a colour. `uv` and `view` ( distance ) belong to the pixel being drawn. */
		composite( color, uv, dist ) {

			// the four nearest low-resolution pixels, weighted by distance on screen and by how well their depth matches
			const size = vec2( textureSize( soft, int( 0 ) ) ).toVar(), s = uv.mul( size ).sub( 0.5 ).toVar(), s0 = s.floor().toVar(), f = s.sub( s0 ).toVar(), sum = vec4( 0 ).toVar(), w = float( 1e-5 ).toVar(), ref = dist.min( u.far ).toVar();
			for ( const [ x, y ] of [ [ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ] ] ) {

				const q = s0.add( vec2( x + 0.5, y + 0.5 ) ).div( size ).toVar(), k = near( distAt( q ), ref ).mul( ( x ? f.x : f.x.oneMinus() ).mul( y ? f.y : f.y.oneMinus() ).add( 0.01 ) ).toVar();
				sum.addAssign( soft.sample( q ).mul( k ) ); w.addAssign( k );

			}
			const a = sum.div( w ).toVar();
			return color.mul( a.a ).add( a.rgb );

		},
		update( camera, dt, windX, windZ ) {

			u.time.value += dt; u.drift.value.x -= windX * dt * 0.35; u.drift.value.y -= windZ * dt * 0.35;
			u.inv.value.copy( camera.projectionMatrixInverse ); u.world.value.copy( camera.matrixWorld ); u.cam.value.copy( camera.position );
			const map = light.shadow?.map; // exists after the first frame
			if ( map?.depthTexture ) { if ( shadowNode.value !== map.depthTexture ) shadowNode.value = map.depthTexture; u.hasShadow.value = light.castShadow ? map.width : 0; u.shadow.value.copy( light.shadow.matrix ); }

		},
	};

}
