// Aerial perspective: land, trees, boat and sea fade into the same air, so the shoreline still reads as one place at 20 km.
// Used as scene.fogNode.
//
//   • density falls off with height, so peaks stand clear above hazy valleys
//   • blue scatters out of the view path sooner than red, so distant ridges turn blue
//   • the colour it fades to is the sky's own horizon in that direction, clouds included, so it always matches: warm towards a low sun,
//     cool away from it, grey under a storm
//   • weather makes it thicker

import * as THREE from 'three/webgpu';
import { Fn, float, vec3, vec4, uniform, output, positionWorld, cameraPosition, pmremTexture, abs, exp, length, max, mix, normalize, select } from 'three/tsl';

export function createHaze( envTexture ) {

	const u = {
		density: uniform( 1 / 13000 ), // extinction per metre at sea level
		height: uniform( 1100 ), // metres for the density to fall to 1/e
		tint: uniform( new THREE.Vector3( 0.72, 0.95, 1.38 ) ), // relative extinction of red, green, blue
	};
	const apply = Fn( ( [ color, world ] ) => {

		const v = world.sub( cameraPosition ), dist = length( v ).toVar(), dir = v.div( max( dist, 1e-3 ) ).toVar();
		// ∫ exp( -y / H ) along the ray
		const k = v.y.div( u.height ).toVar();
		const f = select( abs( k ).lessThan( 1e-3 ), float( 1 ), float( 1 ).sub( exp( k.negate() ) ).div( k ) );
		const depth = dist.mul( u.density ).mul( exp( max( cameraPosition.y, 0 ).div( u.height ).negate() ) ).mul( f );
		const T = exp( vec3( u.tint ).mul( depth ).negate() );
		const sky = pmremTexture( envTexture, normalize( vec3( dir.x, max( dir.y, 0.035 ), dir.z ) ), float( 0.35 ) ).rgb;
		return color.mul( T ).add( sky.mul( vec3( 1 ).sub( T ) ) );

	} );
	return { uniforms: u, apply, fogNode: Fn( () => vec4( apply( output.rgb, positionWorld ), output.a ) )() };

}
