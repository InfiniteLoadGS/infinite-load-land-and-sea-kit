// Post pass: underwater fog and the waterline.
//
// For each pixel we take the point where its view ray leaves the near plane and ask whether it is
// below the wave surface there. Below: the image is attenuated per channel along the view ray
// (Beer-Lambert) and filled with in-scattered light that darkens with depth. Where the near plane
// cuts the surface, a thin dark meniscus line marks the waterline, so a camera half in the water
// shows a clean split. Snell's window itself comes from the surface shader (total internal reflection).

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, uniform, screenUV, getViewPosition, exp, mix, smoothstep, saturate, abs, length, max, select, pow, dot, normalize } from 'three/tsl';

export function createUnderwaterPass( sampler, waterUniforms, colorNode, depthNode ) {

	const u = {
		projectionInverse: uniform( new THREE.Matrix4() ),
		cameraWorld: uniform( new THREE.Matrix4() ),
		absorption: waterUniforms.absorption,
		fogColor: waterUniforms.underwaterColor,
		density: uniform( 0.022 ), // in-scattering density per metre
		enabled: uniform( 1 ),
		brightness: uniform( 2.2 ),
	};

	const node = Fn( () => {

		const uv = screenUV;
		const color = colorNode.sample( uv ).rgb.toVar(); // here: the sky's composite, already clamped
		const depth = depthNode.sample( uv ).x;

		// view-space points at the near plane and at the scene depth
		const nearView = getViewPosition( uv, float( 0 ), u.projectionInverse );
		const sceneView = getViewPosition( uv, depth, u.projectionInverse );
		const nearWorld = u.cameraWorld.mul( vec4( nearView, 1 ) ).xyz;
		const dist = length( sceneView );

		const surface = sampler.heightAt( nearWorld.xz, 2 ).y;
		const below = nearWorld.y.sub( surface ); // < 0 underwater

		// sunlight reaching this depth, blue-green after the red is absorbed
		const depthBelow = max( below.negate(), 0 );
		const sunLight = vec3( waterUniforms.sunColor ).mul( waterUniforms.sunIntensity ).mul( saturate( waterUniforms.sunDirection.y.add( 0.1 ) ) ).mul( 0.18 );
		const fogLit = vec3( u.fogColor ).mul( sunLight.add( 0.25 ) ).mul( u.brightness ).mul( exp( vec3( waterUniforms.absorption ).mul( depthBelow ).mul( - 0.6 ) ) );
		const transmit = exp( vec3( u.absorption ).mul( dist ).negate() );
		const scatter = float( 1 ).sub( exp( u.density.mul( dist ).negate() ) );
		const fogged = color.mul( transmit ).mul( float( 1 ).sub( scatter ) ).add( fogLit.mul( scatter ) );

		const isBelow = below.lessThan( 0 ).and( u.enabled.greaterThan( 0 ) );
		const result = select( isBelow, fogged, color ).toVar();

		// waterline meniscus
		const line = float( 1 ).sub( smoothstep( 0.004, 0.03, abs( below ) ) ).mul( u.enabled );
		result.assign( mix( result, result.mul( 0.25 ).add( vec3( 0.01, 0.04, 0.05 ) ), line.mul( 0.85 ) ) );
		return vec4( result, 1 );

	} )();

	return { node, uniforms: u };

}
