// One material for everything loose on the ground: rock, wood, bark and shell share a texture atlas.
//
// The scans supply shape and grain; colour comes from the landscape's own palette, so the same boulder is grey granite in
// Alpine and red sandstone in Desert. On top of that: moss on damp upward faces, lichen spots, blown sand, snow, wet stone at
// the waterline, bleached driftwood, and a dirt line and darkening where the object meets the ground.

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, texture, uv, varying, positionGeometry, normalGeometry, positionWorld, cameraViewMatrix, property, abs, cross, dot, fract, max, min, mix, normalize, pow, saturate, smoothstep, sin, cos, floor, mx_noise_float } from 'three/tsl';

export const rotY = ( p, a ) => { const c = cos( a ), s = sin( a ); return vec3( p.x.mul( c ).add( p.z.mul( s ) ), p.y, p.z.mul( c ).sub( p.x.mul( s ) ) ); };
// each rock is stretched a little differently. The collision code repeats this ( colliders.js ).
export const squash = ( turn ) => vec3( fract( turn.mul( 7.1 ) ).mul( 0.34 ).add( 0.83 ), fract( turn.mul( 13.7 ) ).mul( 0.45 ).add( 0.72 ), 1 );

export function createDebrisMaterial( { ground, atlas, kind, layer, mean, A, B, look } ) {

	const m = new THREE.MeshStandardNodeMaterial( { metalness: 0 } );
	const rock = kind.type === 'rock', shell = kind.type === 'shell', wood = ! rock && ! shell, big = layer === 'large', cover = layer === 'near';
	const scale = floor( A.w ).div( 256 ), turn = fract( A.w ).div( 0.98 ), a = turn.mul( Math.PI * 2 ), rnd = B.z, pitch = B.w;

	// shape: stretch, pitch (logs lie along the ground they span), turn, and lean with the slope. Ground cover follows the slope
	// completely, vertex by vertex, so no pebble floats; boulders lean only a little and are sunk instead.
	const q = rock && ! cover ? squash( turn ) : vec3( 1 );
	const p0 = positionGeometry.mul( q ).toVar();
	const cp = cos( pitch ), sp = sin( pitch );
	const p1 = vec3( p0.x.mul( cp ).sub( p0.y.mul( sp ) ), p0.x.mul( sp ).add( p0.y.mul( cp ) ), p0.z );
	const p2 = rotY( p1, a ).mul( scale ).toVar(), lean = cover ? 1 : kind.type === 'log' ? 0 : big ? 0 : 0.8;
	const off = dot( p2.xz, B.xy );
	m.positionNode = p2.add( A.xyz ).add( vec3( 0, off.mul( lean ), 0 ) );
	const n0 = normalGeometry.div( q ), n1 = vec3( n0.x.mul( cp ).sub( n0.y.mul( sp ) ), n0.x.mul( sp ).add( n0.y.mul( cp ) ), n0.z ), n2 = rotY( n1, a );
	const vN = varying( vec3( n2.x.sub( B.x.mul( n2.y ).mul( lean ) ), n2.y, n2.z.sub( B.y.mul( n2.y ).mul( lean ) ) ), 'vDebN' );
	// height of this point above the ground plane under it, which drives everything about contact
	const vUp = varying( p2.y.add( off.mul( lean ) ).sub( off ), 'vDebUp' ), vLocal = varying( p2, 'vDebP' ), vRnd = varying( rnd, 'vDebR' ), vSize = varying( cover ? float( 0.12 ) : scale.mul( kind.type === 'log' ? 0.22 : 1 ), 'vDebS' );
	const vGround = varying( vec3( B.x.negate(), 1, B.y.negate() ), 'vDebG' );
	const vLight = ground.light ? varying( ground.light( A.xz ), 'vDebL' ) : vec2( 1 );

	const outN = property( 'vec3', 'debN' ), outR = property( 'float', 'debRough' ), outAO = property( 'float', 'debAO' );
	const pal = ground.palette;
	m.colorNode = Fn( () => {

		const t = texture( atlas.color, uv() ).rgb.div( vec3( ...mean ) ).toVar(), nt = texture( atlas.normal, uv() ).xyz.toVar();
		const N = normalize( vN ).toVar(), T = normalize( cross( vec3( 0.01, 1, 0.02 ), N ) ).toVar(), Bt = cross( N, T ), xy = nt.xy.mul( 2 ).sub( 1 );
		const W = normalize( N.add( T.mul( xy.x ) ).add( Bt.mul( xy.y ) ) ).toVar(), y = positionWorld.y, up = vUp;
		const c = vec3( 1 ).toVar(), rough = float( 0.93 ).toVar();

		if ( rock ) {

			t.assign( mix( vec3( dot( t, vec3( 0.33 ) ) ), t, 0.45 ).min( 1.6 ) ); // keep the grain, drop the original hue
			c.assign( t.mul( kind.round ? mix( vec3( pal.rock ), vec3( pal.pebbles ), 0.7 ) : vec3( pal.rock ) ).mul( vRnd.mul( 0.5 ).add( 0.76 ) ) );
			c.mulAssign( mix( vec3( 1.06, 1, 0.94 ), vec3( 0.95, 1, 1.07 ), fract( vRnd.mul( 5.3 ) ) ) );
			if ( big && ground.detail ) { // close-up grain the 512 px scan cannot hold: the cliff texture, triplanar

				const w = pow( abs( N ), vec3( 4 ) ).toVar(); w.divAssign( w.x.add( w.y ).add( w.z ) );
				const s = vLocal.mul( 0.42 ), tap = ( u ) => texture( ground.detail, u ).depth( ground.detailLayer ).rgb;
				const d = tap( s.zy ).mul( w.x ).add( tap( s.xz ).mul( w.y ) ).add( tap( s.xy ).mul( w.z ) ).mul( 2 );
				c.mulAssign( mix( vec3( 1 ), pow( vec3( dot( d, vec3( 0.333 ) ) ), vec3( 2 ) ), 0.6 ) );

			}
			const spots = mx_noise_float( vLocal.mul( 5.5 ).add( vRnd.mul( 40 ) ) ).add( mx_noise_float( vLocal.mul( 17 ) ).mul( 0.5 ) ).toVar();
			c.assign( mix( c, vec3( 0.36, 0.38, 0.2 ).mul( t.x.mul( 0.4 ).add( 0.7 ) ), smoothstep( 0.32, 0.5, spots ).mul( look.lichen ).mul( smoothstep( - 0.2, 0.5, W.y ) ).mul( 0.75 ) ) );
			const moss = look.moss.mul( smoothstep( 0.15, 0.8, W.y.add( spots.mul( 0.5 ) ) ) ).mul( smoothstep( 0.25, 0.65, ground.moisture.add( vRnd.sub( 0.5 ).mul( 0.7 ) ) ) ).mul( smoothstep( 2, 4, y ) );
			c.assign( mix( c, vec3( pal.grass ).mul( vec3( 0.55, 0.72, 0.4 ) ).mul( spots.mul( 0.5 ).add( 0.9 ) ), saturate( moss ).mul( 0.9 ) ) );
			c.assign( mix( c, vec3( pal.sand ), look.dust.mul( smoothstep( 0.55, 0.95, W.y.add( spots.mul( 0.35 ) ) ) ).mul( 0.7 ) ) );

		} else if ( wood ) {

			const bark = ( cover ? mix( t, vec3( 1 ), 0.25 ).mul( mix( vec3( 0.2, 0.105, 0.045 ), vec3( 0.3, 0.2, 0.1 ), fract( vRnd.mul( 7.7 ) ) ) ) : t.mul( vec3( ...mean ) ) ).mul( vRnd.mul( 0.5 ).add( cover ? 0.75 : 1.05 ) );
			// salt and sun turn wood silver near the sea; driftwood always is
			const grey = kind.drift ? float( 1 ) : look.bleach.mul( smoothstep( 5, 2.2, y ) );
			c.assign( mix( bark, vec3( 0.42, 0.385, 0.33 ).mul( pow( dot( t, vec3( 0.333 ) ), 0.7 ) ), grey ) );
			const moss = look.moss.mul( smoothstep( 0.2, 0.75, W.y.add( mx_noise_float( vLocal.mul( 4 ) ).mul( 0.6 ) ) ) ).mul( smoothstep( 4, 7, y ) );
			c.assign( mix( c, vec3( pal.grass ).mul( vec3( 0.5, 0.7, 0.36 ) ), moss.mul( cover ? 0.25 : 0.8 ) ) );

		} else { c.assign( t.mul( mix( vec3( 0.62, 0.5, 0.38 ), vec3( 0.72, 0.68, 0.62 ), vRnd ) ) ); rough.assign( 0.45 ); }

		// dirt line: the ground's own soil or sand creeps up the bottom of everything
		const foot = smoothstep( vSize.mul( 0.22 ), 0, up.add( mx_noise_float( vLocal.mul( 9 ) ).mul( vSize ).mul( 0.07 ) ) );
		c.assign( mix( c, mix( vec3( pal.soil ), vec3( pal.sand ), max( look.dust, smoothstep( 4, 2, y ) ) ).mul( 0.7 ), foot.mul( cover ? 0.35 : 0.7 ) ) );
		c.assign( mix( c, vec3( pal.snow ), smoothstep( - 60, 90, y.sub( ground.snowLine ) ).mul( smoothstep( 0.35, 0.7, W.y ) ).mul( ground.snowAmount ) ) );
		if ( ground.snowfall ) c.assign( mix( c, vec3( pal.snow ), smoothstep( 0.02, 0.3, ground.snowfall.mul( 1.25 ).sub( smoothstep( 0.9, 0.3, W.y ) ).add( mx_noise_float( vLocal.mul( 3 ) ).mul( 0.15 ) ) ).mul( smoothstep( 0.8, 1.8, y ) ).mul( smoothstep( 0, 0.12, ground.snowfall ) ) ) );
		const wet = max( smoothstep( 1.15, 0.2, y ), ground.wetness ? ground.wetness.mul( smoothstep( - 0.5, 0.4, W.y ).mul( 0.4 ).add( 0.55 ) ) : float( 0 ) );
		c.mulAssign( mix( float( 1 ), float( 0.45 ), wet ) );
		rough.assign( mix( rough, 0.3, wet.mul( 0.9 ) ) );

		outN.assign( cover ? normalize( W.add( vGround.mul( 0.45 ) ) ) : W ); // tiny pieces light like the ground they lie on, or they read as black specks
		outR.assign( rough );
		// contact shading: sky is hidden near the ground and on undersides
		const contact = smoothstep( vSize.mul( - 0.05 ), vSize.mul( 0.5 ), up );
		outAO.assign( vLight.y.mul( cover ? nt.z.mul( 0.5 ).add( 0.5 ) : nt.z ).mul( contact.mul( cover ? 0.35 : 0.65 ).add( cover ? 0.65 : 0.35 ) ).mul( saturate( W.y.mul( 0.4 ).add( 0.72 ) ) ) );
		return vec4( c.mul( contact.mul( cover ? 0.2 : 0.4 ).add( cover ? 0.8 : 0.6 ) ), 1 );

	} )();
	m.normalNode = normalize( cameraViewMatrix.mul( vec4( outN, 0 ) ).xyz );
	m.roughnessNode = outR;
	m.aoNode = outAO;
	m.receivedShadowNode = Fn( ( [ shadow ] ) => shadow.mul( vLight.x ) );
	return m;

}
