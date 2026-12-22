// Water surface material (TSL). Everything is computed per pixel from the FFT textures:
//
//  • Normals from summed slopes, corrected for choppy displacement:
//      n ∝ ( -∂h/∂x / (1 + ∂Dx/∂x),  1,  -∂h/∂z / (1 + ∂Dz/∂z) )
//  • Exact unpolarised Fresnel for a dielectric (air n=1.0, water n=1.333). From below this
//    gives total internal reflection past 48.6°, which is what makes Snell's window.
//  • Reflections: planar reflection of objects (oblique-clipped mirror camera) over a PMREM of the sky,
//    with blur from wave roughness that grows with distance (sub-pixel waves average out).
//  • Refraction: screen-space, offset by the normal, faded near the camera and in shallow water,
//    rejected where the offset sample lands in front of the surface.
//  • Beer-Lambert absorption per colour channel along the refracted path: T = exp(-σa · d).
//  • In-scattering colour lit by sky and sun, plus subsurface light through thin wave crests.
//  • GGX sun glints; whitecap foam from the Jacobian; shoreline and contact foam.

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, uniform, attribute, varying, positionLocal, positionWorld, positionView, cameraPosition,
	cameraNear, cameraFar, normalize, dot, max, min, mix, pow, exp, sqrt, abs, length, clamp, saturate, smoothstep, select,
	reflect, refract, frontFacing, screenUV, viewportSharedTexture, viewportDepthTexture, viewportSafeUV, perspectiveDepthToViewZ,
	pmremTexture, reflector, texture, mx_noise_float, mx_worley_noise_float, time, sin, cos, log2, int, If, Discard, step } from 'three/tsl';

export const WATER_IOR = 1.333;

// Fresnel reflectance for unpolarised light, n1 → n2 (returns 1 on total internal reflection)
const fresnelDielectric = Fn( ( [ cosI_in, n1, n2 ] ) => {

	const cosI = saturate( cosI_in );
	const eta = n1.div( n2 );
	const sinT2 = eta.mul( eta ).mul( float( 1 ).sub( cosI.mul( cosI ) ) );
	const cosT = sqrt( max( float( 1 ).sub( sinT2 ), 0 ) );
	const rs = n1.mul( cosI ).sub( n2.mul( cosT ) ).div( n1.mul( cosI ).add( n2.mul( cosT ) ) );
	const rp = n1.mul( cosT ).sub( n2.mul( cosI ) ).div( n1.mul( cosT ).add( n2.mul( cosI ) ) );
	const R = rs.mul( rs ).add( rp.mul( rp ) ).mul( 0.5 );
	return select( sinT2.greaterThan( 1 ), float( 1 ), R );

} );

// GGX / Trowbridge-Reitz specular with Smith-Schlick visibility, for the sun
const ggxSun = Fn( ( [ N, V, L, roughness, F ] ) => {

	const H = normalize( V.add( L ) );
	const NoH = saturate( dot( N, H ) ), NoL = saturate( dot( N, L ) ), NoV = max( dot( N, V ), 1e-3 );
	const a = roughness.mul( roughness );
	const a2 = a.mul( a );
	const d = NoH.mul( NoH ).mul( a2.sub( 1 ) ).add( 1 );
	const D = a2.div( d.mul( d ).mul( Math.PI ) );
	const k = a.mul( 0.5 );
	const vis = float( 0.25 ).div( NoL.mul( float( 1 ).sub( k ) ).add( k ).mul( NoV.mul( float( 1 ).sub( k ) ).add( k ) ) );
	return D.mul( vis ).mul( F ).mul( NoL );

} );

// Water pushed around by the boat, as a height offset in metres at world xz. Three parts, all scaled
// with speed U:
//   • a bow wave piled up ahead of the stem and a trough along the hull,
//   • the Kelvin wake: the two diverging arms that trail at ±19.5° from the boat's track (true for any
//     deep-water ship at any speed), with crests running obliquely along them,
//   • transverse waves inside the wedge, whose wavelength 2πU²/g makes them travel at the boat's speed.
export function boatWake( u, xz ) {

	const rel = xz.sub( u.boatPos );
	const lx = rel.dot( u.boatFwd ); // ahead of the boat's centre
	const lz = abs( rel.dot( vec2( u.boatFwd.y.negate(), u.boatFwd.x ) ) ); // distance from the track
	const U = max( u.boatSpeed, 0.5 );
	const s = smoothstep( 0.4, 4, u.boatSpeed ).mul( u.wakeStrength );
	const sp = saturate( U.div( 10 ) );

	const bow = exp( lx.sub( 2.4 ).div( 0.9 ).pow( 2 ).add( lz.div( 1.1 ).pow( 2 ) ).negate() ).mul( sp.mul( 0.3 ) );
	const trough = exp( lx.add( 0.4 ).div( 2.4 ).pow( 2 ).add( lz.div( 1.8 ).pow( 2 ) ).negate() ).mul( sp.mul( - 0.16 ) );

	const d = max( lx.add( 2.7 ).negate(), 0 ); // distance behind the stern
	const behind = smoothstep( 0, 2, d );
	const kT = float( 9.81 ).div( U.mul( U ) ); // transverse wavenumber g/U²
	const width = d.mul( 0.08 ).add( 0.7 );
	const arm = exp( lz.sub( d.mul( 0.354 ) ).div( width ).pow( 2 ).negate() ); // tan 19.47° = 0.354
	const kD = kT.mul( 2.2 ); // divergent crests are shorter
	const divergent = sin( kD.mul( d.mul( 0.82 ).add( lz.mul( 0.57 ) ) ) ).mul( arm ).mul( 0.16 );
	const inside = smoothstep( 0.354, 0.25, lz.div( max( d, 0.5 ) ) );
	const transverse = cos( kT.mul( d ) ).mul( inside ).mul( 0.07 );
	const fade = exp( d.div( 70 ).negate() ).div( sqrt( d.div( 6 ).add( 1 ) ) );
	const kelvin = divergent.add( transverse ).mul( fade ).mul( behind ).mul( sp.mul( 0.7 ).add( 0.3 ) );

	return bow.add( trough ).add( kelvin ).mul( s ).mul( step( lx.abs().add( lz ), 400 ) );

}

export function createWaterUniforms() {

	return {
		gridScale: uniform( 1 ),
		gridCenter: uniform( new THREE.Vector2() ),
		sunDirection: uniform( new THREE.Vector3( 0, 1, 0 ) ),
		sunColor: uniform( new THREE.Color( 1, 0.95, 0.85 ) ),
		sunIntensity: uniform( 6 ),
		absorption: uniform( new THREE.Color( 0.42, 0.075, 0.04 ) ), // σa per metre (R, G, B)
		scatterColor: uniform( new THREE.Color( 0.012, 0.075, 0.11 ) ), // in-scattering albedo of the water body
		sssColor: uniform( new THREE.Color( 0.05, 0.45, 0.35 ) ),
		sssStrength: uniform( 1.2 ),
		waveHeightRef: uniform( 2 ), // ~Hs, scales the crest SSS mask
		refractionStrength: uniform( 0.06 ),
		roughness: uniform( 0.045 ),
		planarStrength: uniform( 1 ),
		planarDistortion: uniform( 0.2 ),
		specularStrength: uniform( 1 ),
		foamStrength: uniform( 1 ),
		foamColor: uniform( new THREE.Color( 0.92, 0.95, 0.97 ) ),
		shoreFoam: uniform( 1 ),
		shoreWidth: uniform( 1.6 ),
		contactFoam: uniform( 0.35 ),
		fogDensity: uniform( 1 / 14000 ),
		underwaterColor: uniform( new THREE.Color( 0.05, 0.3, 0.36 ) ), // shared with the underwater pass
		boatPos: uniform( new THREE.Vector2( 1e6, 1e6 ) ),
		boatFwd: uniform( new THREE.Vector2( 1, 0 ) ),
		boatSpeed: uniform( 0 ),
		boatInverse: uniform( new THREE.Matrix4() ),
		wakeStrength: uniform( 1 ),
		turbidity: uniform( 0.45 ), // scattering per metre
		hull: uniform( new THREE.Vector4( - 2.72, 2.68, 0.4, 1.03 ) ), // cut-out: x from, x to, taper start, half width
		hullTop: uniform( 0.48 ), // cut-out height (boat space)
		hullTaper: uniform( 0.9 ),
		debugView: uniform( 0 ),
	};

}

/**
 * @param {OceanSimulation} sim
 * @param {OceanSampler} sampler
 * @param {FoamField} foam
 * @param {object} u          from createWaterUniforms()
 * @param {THREE.Texture} envMap  PMREM of the sky (sun disc removed, the sun is analytic)
 * @param {object} opts       { planar: boolean, camera }
 */
export function createWaterMaterial( sim, sampler, foam, u, envMap, { planar = true } = {} ) {

	const material = new THREE.MeshBasicNodeMaterial();
	material.side = THREE.DoubleSide;
	material.transparent = true; // drawn after opaque objects, so refraction can read them
	material.depthWrite = true;
	material.name = 'OceanSurface';
	material.envNode = null;

	// ------------------------------------------------------------ vertex
	const local = positionLocal.xz.mul( u.gridScale );
	const x0 = local.add( u.gridCenter );
	const spacing = attribute( 'spacing', 'float' ).mul( u.gridScale );
	const shallowV = sampler.shallowFactor( x0 );
	const disp = sampler.displacement( x0, spacing ).mul( shallowV );
	material.positionNode = vec3( x0.x.add( disp.x ), disp.y.add( boatWake( u, x0 ) ), x0.y.add( disp.z ) );
	const vX0 = varying( x0, 'vOceanX0' );
	// no glitter in the shadow of the mountains. Read per vertex: the fragment stage already uses all 16 textures WebGPU guarantees
	const vSunSeen = varying( sampler.sunVisibility ? sampler.sunVisibility( x0 ) : float( 1 ), 'vSunSeen' );
	const vHeight = varying( disp.y, 'vOceanHeight' );

	// ------------------------------------------------------------ fragment
	// planar reflection: a mirrored camera renders the scene (sky excluded, see main.js) into a texture
	const refl = planar ? reflector( { resolutionScale: 0.5, bounces: false } ) : null;
	material.userData.reflector = refl;
	const envSample = ( dir, rough ) => pmremTexture( envMap, dir, rough );

	const output = Fn( () => {

		const shallow = sampler.shallowFactor( vX0 );
		const der = sampler.derivatives( vX0 ).mul( shallow ).toVar();
		// slopes of the boat's wake, by central differences
		const e = 0.12;
		const wC = boatWake( u, vX0 );
		const wx = boatWake( u, vX0.add( vec2( e, 0 ) ) ).sub( boatWake( u, vX0.sub( vec2( e, 0 ) ) ) ).div( 2 * e );
		const wz = boatWake( u, vX0.add( vec2( 0, e ) ) ).sub( boatWake( u, vX0.sub( vec2( 0, e ) ) ) ).div( 2 * e );
		der.x.addAssign( wx );
		der.y.addAssign( wz );
		const Nup = normalize( vec3(
			der.x.negate().div( max( der.z.add( 1 ), 0.2 ) ),
			1,
			der.y.negate().div( max( der.w.add( 1 ), 0.2 ) )
		) ).toVar();

		const toCam = cameraPosition.sub( positionWorld );
		const dist = length( toCam );
		const V = toCam.div( dist ).toVar();
		const L = u.sunDirection;
		const above = frontFacing;

		// --- roughness: detail finer than a pixel is averaged away by mips, so distant water
		//     reflects like a rougher surface (a cheap stand-in for LEAN/Toksvig mapping)
		const rough = clamp( u.roughness.add( saturate( log2( dist.div( 40 ) ).div( 7 ) ).mul( 0.16 ) ), 0.02, 0.5 ).toVar();

		// ================================================= above water (front faces)
		const N = Nup;
		const NoV = max( dot( N, V ), 0 );
		const F = fresnelDielectric( NoV, float( 1 ), float( WATER_IOR ) ).toVar();

		// reflection: environment + planar
		const Rv = reflect( V.negate(), N );
		const R = normalize( vec3( Rv.x, max( Rv.y, 0.002 ), Rv.z ) );
		let reflection = envSample( R, rough ).rgb;
		if ( planar ) {

			const distort = N.xz.mul( u.planarDistortion ).div( dist.mul( 0.03 ).add( 1 ) );
			refl.uvNode = refl.uvNode.add( distort );
			// a flat mirror is only right where the surface is nearly flat: fade it out on steep slopes
			const flat = float( 1 ).sub( smoothstep( 0.05, 0.25, length( N.xz ) ) );
			// and the mirror is the plane y = 0, so it only lines up with objects while the waves are small:
			// fade it out as the significant wave height grows (gone by about 2 m)
			const calm = saturate( float( 1.25 ).sub( u.waveHeightRef.mul( 0.6 ) ) );
			const pw = refl.a.mul( u.planarStrength ).mul( float( 1 ).sub( smoothstep( 0.12, 0.4, rough ) ) ).mul( flat ).mul( calm );
			reflection = mix( reflection, refl.rgb, saturate( pw ) );

		}

		// refraction and the thickness of water behind the surface
		const surfZ = positionView.z; // negative
		const depth0 = viewportDepthTexture( screenUV ).x;
		const scene0 = perspectiveDepthToViewZ( depth0, cameraNear, cameraFar );
		const thick0 = max( surfZ.sub( scene0 ), 0 ).toVar();
		const fadeNear = smoothstep( 0.5, 8, dist );
		const fadeShallow = smoothstep( 0, 0.25, thick0 ); // only the last few cm stay undistorted, so submerged hulls still waver
		const offset = N.xz.mul( u.refractionStrength ).mul( fadeNear ).mul( fadeShallow ).div( dist.mul( 0.02 ).add( 1 ) );
		const uvR = viewportSafeUV( screenUV.add( offset ) );
		const depthR = viewportDepthTexture( uvR ).x;
		const sceneR = perspectiveDepthToViewZ( depthR, cameraNear, cameraFar );
		const validR = sceneR.lessThan( surfZ ); // the offset sample is really behind the water
		const uvRefr = select( validR, uvR, screenUV );
		const thick = select( validR, surfZ.sub( sceneR ), thick0 );
		// Light from the scene point travels to the surface along the *refracted* ray, which is much
		// steeper than the view ray at grazing angles (Snell: sinθt = sinθi / 1.333). So: vertical depth of
		// the point under the surface, divided by cos θt.
		const vertical = thick.mul( dist ).div( max( abs( surfZ ), 1e-3 ) ).mul( max( V.y, 0.0 ) );
		const sinI2 = float( 1 ).sub( NoV.mul( NoV ) );
		const cosT = sqrt( float( 1 ).sub( sinI2.div( WATER_IOR * WATER_IOR ) ) );
		const pathLen = vertical.div( max( cosT, 0.3 ) ).toVar();
		const sceneColor = viewportSharedTexture( uvRefr ).rgb;
		// absorption on the way out, plus absorption of the light on its way down to the object (≈ its depth),
		// plus scattering by particles that hides things within a metre or two
		const transmit = exp( vec3( u.absorption ).mul( pathLen.add( vertical ) ).add( u.turbidity.mul( pathLen ) ).negate() ).toVar();

		// light inside the water: in-scattering lit by sky and sun, plus SSS through crests
		const skyAmbient = envSample( vec3( 0, 1, 0 ), float( 1 ) ).rgb;
		const sunUp = saturate( L.y ).add( 0.05 );
		const sunLight = vec3( u.sunColor ).mul( u.sunIntensity );
		const body = vec3( u.scatterColor ).mul( skyAmbient.add( sunLight.mul( sunUp ).mul( 0.25 ) ) );
		// Subsurface: light entering the back of a wave and leaving towards the viewer, strongest
		// on high, thin crests seen against the sun (after Atlas / Sea of Thieves style approximations).
		const crest = saturate( vHeight.div( u.waveHeightRef.mul( 0.5 ) ) );
		const Lh = normalize( vec3( L.x, 0.2, L.z ) );
		const backLit = pow( saturate( dot( V.negate(), Lh ) ), 4 ).mul( pow( float( 0.5 ).sub( dot( L, N ).mul( 0.5 ) ), 3 ) ).mul( 4 );
		const facing = pow( saturate( dot( V, N ) ), 2 ).mul( 0.35 );
		const sss = vec3( u.sssColor ).mul( sunLight ).mul( u.sssStrength ).mul( crest.mul( backLit ).add( facing.mul( 0.25 ) ) ).mul( 0.12 );
		const inWater = body.add( sss );
		const refracted = sceneColor.mul( transmit ).add( inWater.mul( vec3( 1 ).sub( transmit ) ) );

		// sun glints
		const spec = ggxSun( N, V, L, max( rough, 0.03 ), fresnelDielectric( saturate( dot( V, normalize( V.add( L ) ) ) ), float( 1 ), float( WATER_IOR ) ) )
			.mul( sunLight ).mul( u.specularStrength ).mul( smoothstep( - 0.02, 0.05, L.y ) );

		let colorAbove = mix( refracted, reflection, F ).add( spec.mul( vSunSeen ) );

		// --- foam
		// whitecaps: where the combined surface is squeezed or folding (Jacobian), plus the persistent,
		// advected foam field near the camera (foam.js) that leaves trails behind breaking crests
		const Jnow = sampler.jacobian( vX0, null, shallow );
		const crestNow = saturate( foam.u.threshold.sub( Jnow ).mul( foam.u.gain ) );
		const fuv = vX0.sub( foam.u.origin ).div( foam.u.extent );
		const edge = min( min( fuv.x, fuv.y ), min( float( 1 ).sub( fuv.x ), float( 1 ).sub( fuv.y ) ) );
		const inField = smoothstep( 0.0, 0.08, edge );
		const foamTex = texture( foam.texture, fuv ).toVar();
		const stored = foamTex.r;
		const foamRaw = mix( crestNow, max( stored, crestNow ), inField );
		const n1 = mx_noise_float( vec3( vX0.mul( 0.35 ), time.mul( 0.12 ) ) ).mul( 0.5 ).add( 0.5 );
		const n2 = mx_noise_float( vec3( vX0.mul( 1.7 ), time.mul( 0.3 ) ) ).mul( 0.5 ).add( 0.5 );
		const breakup = n1.mul( 0.65 ).add( n2.mul( 0.35 ) );
		const whitecap = smoothstep( 0.18, 0.75, foamRaw.mul( breakup.mul( 1.3 ).add( 0.25 ) ) ).mul( u.foamStrength );

		// shoreline: animated bands in the last few metres of depth, from the seabed height map
		const waterDepth = sampler.seabed( positionWorld.xz ).negate().add( positionWorld.y );
		const shoreT = saturate( float( 1 ).sub( waterDepth.div( u.shoreWidth ) ) );
		const bands = sin( waterDepth.mul( 3.5 ).sub( time.mul( 1.6 ) ).add( n1.mul( 6 ) ) ).mul( 0.5 ).add( 0.5 );
		const shore = shoreT.mul( smoothstep( 0.3, 0.85, bands.mul( shoreT ).add( shoreT.mul( 0.5 ) ).mul( n1.add( 0.45 ) ) ) ).mul( u.shoreFoam );

		// contact foam where the water meets anything (buoys, rocks, the beach)
		const contact = float( 1 ).sub( smoothstep( 0, u.contactFoam, thick0 ) ).mul( n2.mul( 0.6 ).add( 0.4 ) ).mul( 0.8 ).mul( step01( u.contactFoam ) );

		// white water on the steepest wake crests and the bow wave
		// The boat's foam starts as solid white water, then opens into a lace of bubbles and thins to nothing:
		// the amount left sets how much of a cell pattern is covered, so it breaks up instead of fading like smoke.
		const churn = saturate( foamTex.g.mul( inField ).add( smoothstep( 0.07, 0.2, wC ).mul( 0.35 ).mul( smoothstep( 3, 9, u.boatSpeed ) ) ) ).toVar();
		const wakeFoam = float( 0 ).toVar(), foamShade = float( 1 ).toVar();
		If( churn.greaterThan( 0.02 ), () => {

			const q = vX0.add( vec2( n2, n1 ).mul( 0.9 ) );
			const cells = mx_worley_noise_float( vec3( q.mul( 1.15 ), time.mul( 0.1 ) ) ).mul( 0.58 ).add( mx_worley_noise_float( vec3( q.mul( 3.7 ), time.mul( 0.2 ) ) ).mul( 0.42 ) );
			const cut = mix( float( 0.92 ), float( - 0.1 ), churn );
			wakeFoam.assign( smoothstep( cut, cut.add( 0.26 ), cells ).mul( smoothstep( 0.02, 0.2, churn ) ).mul( 0.95 ) );
			foamShade.assign( mix( float( 1 ), smoothstep( 0.05, 0.65, cells ).mul( 0.45 ).add( 0.62 ), wakeFoam ) ); // hollows between bubble rafts are darker

		} );
		const foamMask = saturate( whitecap.add( shore ).add( contact ).add( wakeFoam ) ).toVar();
		const foamLight = sunLight.mul( saturate( dot( Nup, L ) ).mul( 0.9 ).add( 0.1 ) ).mul( 0.12 ).add( skyAmbient.mul( 0.85 ) );
		// bubbles under the surface turn churned water pale green
		colorAbove = mix( colorAbove, vec3( 0.1, 0.4, 0.44 ).mul( foamLight ), churn.mul( 0.4 ) );
		colorAbove = mix( colorAbove, vec3( u.foamColor ).mul( foamLight ).mul( foamShade ), foamMask );

		// distance haze towards the horizon colour of the sky
		const horizon = envSample( normalize( vec3( V.x.negate(), 0.04, V.z.negate() ) ), float( 0.35 ) ).rgb;
		colorAbove = mix( colorAbove, horizon, float( 1 ).sub( exp( dist.mul( u.fogDensity ).negate() ) ) );

		// ================================================= below water (back faces)
		const Nd = Nup.negate();
		const cosB = max( dot( Nd, V ), 0 );
		const Fb = fresnelDielectric( cosB, float( WATER_IOR ), float( 1 ) ); // 1 beyond the critical angle
		const T = refract( V.negate(), Nd, WATER_IOR ); // into the air (zero vector on TIR)
		const skyThrough = envSample( normalize( vec3( T.x, max( T.y, 0.001 ), T.z ) ), float( 0.04 ) ).rgb;
		const sunThrough = pow( saturate( dot( T, L ) ), 900 ).mul( sunLight ).mul( 3 );
		// beyond the critical angle the surface mirrors the water below: the same lit fog colour the post pass uses
		const deepColor = vec3( u.underwaterColor ).mul( sunLight.mul( saturate( L.y.add( 0.1 ) ) ).mul( 0.18 ).add( 0.25 ) ).mul( 2.2 );
		const colorBelow = mix( skyThrough.add( sunThrough ), deepColor, Fb ).add( vec3( u.foamColor ).mul( skyAmbient ).mul( whitecap ).mul( 0.5 ) );

		const color = select( above, colorAbove, colorBelow ).toVar();

		// debug views
		If( u.debugView.equal( 1 ), () => {

			color.assign( Nup.mul( 0.5 ).add( 0.5 ) );

		} ).ElseIf( u.debugView.equal( 2 ), () => {

			color.assign( vec3( foamMask ) );

		} ).ElseIf( u.debugView.equal( 3 ), () => {

			color.assign( vec3( saturate( vHeight.div( u.waveHeightRef ).add( 0.5 ) ) ) );

		} ).ElseIf( u.debugView.equal( 4 ), () => {

			color.assign( transmit );

		} ).ElseIf( u.debugView.equal( 5 ), () => {

			color.assign( vec3( F ) );

		} ).ElseIf( u.debugView.equal( 6 ), () => {

			color.assign( sceneColor );

		} );

		// keep the sea out of the boat: no water drawn inside the hull below the deck
		const lp = u.boatInverse.mul( vec4( positionWorld, 1 ) ).xyz;
		const halfW = u.hull.w.mul( float( 1 ).sub( smoothstep( u.hull.z, u.hull.y, lp.x ).mul( u.hullTaper ) ) );
		const inHull = lp.x.greaterThan( u.hull.x ).and( lp.x.lessThan( u.hull.y ) ).and( abs( lp.z ).lessThan( halfW ) ).and( lp.y.lessThan( u.hullTop ) ).and( lp.y.greaterThan( - 0.55 ) ); // bounded below too: an open-ended prism, tilted by pitch or roll, cut stripes through the sea far away
		If( inHull, () => { Discard(); } );

		return vec4( color, 1 );

	} );

	material.colorNode = output();
	material.opacityNode = float( 1 );
	return material;

}

// 1 when x > 0 (lets a uniform switch a term off completely)
function step01( x ) {

	return select( x.greaterThan( 0 ), float( 1 ), float( 0 ) );

}
