// The whole sky as one object. In a project of your own:
//
//   const sky = new Sky( renderer, scene, { sun: directionalLight, quality: 'high', ground } );
//   scene.fogNode = sky.haze.fogNode;                                  // aerial perspective
//   post.outputNode = vec4( sky.composite( scenePass ), 1 );           // clouds, mist and sun shafts
//   sky.setSun( elevationDegrees, azimuthDegrees );
//   sky.weather.set( 'Rain' );   or   sky.weather.setStorm( 0.8 );
//   each frame: sky.update( camera, dt );   before rendering
//
// What it does to the scene by itself: draws the sky, sets scene.environment, colours `sun`, and puts moving cloud shadows on
// everything `sun` lights (through light.colorNode, so no material has to know about it).
//
// What you can read from it (TSL):
//   sky.clouds.shadowAt( worldPosition )    share of direct light left by the clouds, for materials that do their own lighting
//   sky.weather.ground.wetness, .puddles, .snow, .flood, .rain         for your ground shader (weather.js)
//   sky.atmosphere.sky( direction )         radiance of the clear sky
// and on the CPU: sky.lightDirection, sky.lightColor, sky.weather.now.wind, sky.flash
//
// `ground` tells the sky about your land. All parts are optional TSL functions of world xz:
//   height     metres, so mist follows the land and rain stops at it
//   mist       0..1, where mist gathers
//   sun        0..1, the land's own large-scale shadows
//   canopy     vec2( leaf cover 0..1, height where leaves begin ), so rain and snow stop under trees
//   surface    metres of water on top of the ground (rivers), so splashes land on it

import * as THREE from 'three/webgpu';
import { Fn, float, vec2, vec3, vec4, uniform, screenUV, positionLocal, positionWorld, positionGeometry, cameraPosition, dot, exp, length, max, min, mix, normalize, saturate, select, smoothstep, step } from 'three/tsl';
import { Atmosphere } from './atmosphere.js';
import { Clouds, CLOUD_QUALITY } from './clouds.js';
import { Weather } from './weather.js';
import { Stars } from './stars.js';
import { createHaze } from './haze.js';
import { createAir } from './air.js';
import { Precipitation, Lightning } from './precipitation.js';

export const SKY_LAYER = 1; // the sky and the rain are hidden from planar reflections; the environment map covers the sky there
const S = THREE.MathUtils.smoothstep, SUN = 9;

export class Sky {

	constructor( renderer, scene, { sun, quality = 'high', volumetric = undefined, ground = null, weather = 'Partly cloudy', layer = SKY_LAYER } = {} ) {

		Object.assign( this, { renderer, scene, sun, quality, ground } );
		this.atmosphere = new Atmosphere( renderer );
		this.clouds = new Clouds( renderer, this.atmosphere, { quality, volumetric } );
		this.weather = new Weather( weather );
		this.weather.settle();
		this.settings = { elevation: 24, azimuth: 200, hour: 9, turbidity: 2, rayleigh: 1, haze: 1 / 24000, mist: 1, shafts: 1, precipitation: true, coverage: 0, density: 1, wind: 1, exposure: 1 };
		this.sunDirection = new THREE.Vector3( 0, 1, 0 ); this.lightDirection = new THREE.Vector3( 0, 1, 0 ); this.lightColor = new THREE.Color(); this.lightIntensity = 0;
		this.moonColor = new THREE.Color( 0.62, 0.76, 1 ); this.flash = 0; this.dark = 0;
		this.u = { light: uniform( new THREE.Color() ), sun: uniform( new THREE.Vector3( 0, 1, 0 ) ), disc: uniform( new THREE.Color() ), night: uniform( 0 ), flash: uniform( 0 ), under: uniform( 1 ) };

		// every lit surface sees the sun through the clouds
		if ( sun ) sun.colorNode = vec3( this.u.light ).mul( this.clouds.shadowAt( positionWorld ) );

		// the dome, and a second one without the sun's disc for the environment map
		const dome = ( radius, env ) => {

			const m = new THREE.MeshBasicNodeMaterial( { side: THREE.BackSide, depthWrite: false, fog: false } );
			m.colorNode = Fn( () => {

				const dir = normalize( env ? positionLocal : positionWorld.sub( cameraPosition ) ).toVar(), up = max( dir.y, 0 ), u = this.u;
				const c = this.atmosphere.sky( dir ).toVar();
				c.addAssign( mix( vec3( 0.05, 0.085, 0.16 ), vec3( 0.014, 0.028, 0.075 ), smoothstep( 0, 0.55, up ) ).mul( u.night ) );
				if ( ! env ) { // the sun: half a degree wide, a little darker at its rim

					const d = dot( dir, u.sun ).oneMinus().mul( 2 ), r = d.div( 0.0000235 );
					c.addAssign( vec3( u.disc ).mul( smoothstep( 1, 0.8, r ) ).mul( mix( float( 1 ), float( 0.55 ), saturate( r ) ) ).mul( smoothstep( - 0.012, 0, dir.y ) ) );

				}
				c.assign( mix( c, this.clouds.hazy( c ), smoothstep( 0.16, 0.02, dir.y ) ) ); // no blue strip under a closed sky
				const f = this.clouds.flat( dir, env ? float( 1 ) : this.clouds.u.sheet ).toVar();
				c.assign( c.mul( f.a ).add( f.rgb ) );
				if ( env ) c.mulAssign( mix( float( 1 ), this.u.under, smoothstep( - 0.1, 0.3, dir.y ) ) );
				return vec4( c, 1 );

			} )();
			if ( ! env ) m.depthNode = float( 1 ); // on the far plane, behind every hill
			const mesh = new THREE.Mesh( new THREE.SphereGeometry( radius, 48, 24 ), m );
			mesh.frustumCulled = false; mesh.renderOrder = - 10;
			return mesh;

		};
		this.dome = dome( 900, false ); this.dome.name = 'Sky'; this.dome.layers.set( layer ); scene.add( this.dome );
		this.envScene = new THREE.Scene(); this.envScene.add( dome( 40, true ) );
		this.pmrem = new THREE.PMREMGenerator( renderer );
		this.stars = new Stars( scene, layer );

		this.layer = layer;
		if ( ground ) this.setGround( ground );
		this.lightning = new Lightning( scene, this.clouds );
		this.lightning.mesh.layers.set( layer );

		this._apply( 0 );
		this.atmosphere.update();
		this._environment();
		scene.environment = this.envTexture;
		this.haze = createHaze( this.envTexture );

	}

	/** Describe the land (see the top of this file). Give it to the constructor, or call this once your terrain exists, before composite(). */
	setGround( ground ) {

		this.ground = ground;
		if ( this.precipitation ) this.scene.remove( this.precipitation.group );
		this.precipitation = new Precipitation( { atmosphere: this.atmosphere, clouds: this.clouds, ground, quality: this.quality } );
		this.precipitation.group.traverse( ( o ) => o.layers.set( this.layer ) );
		this.scene.add( this.precipitation.group );

	}

	_environment() {

		this.envTarget = this.pmrem.fromScene( this.envScene, 0, 0.1, 200, { renderTarget: this.envTarget ?? null } );
		this.envTexture = this.envTarget.texture;
		this._envAge = 0; this._envDirty = false;

	}

	setSun( elevation, azimuth, hour = this.settings.hour ) { Object.assign( this.settings, { elevation, azimuth, hour } ); }

	// weather and sun position → every knob
	_apply( dt ) {

		const s = this.settings, w = this.weather, n = w.now, cu = this.clouds.u, au = this.atmosphere.u, el = s.elevation, u = this.u;
		this.sunDirection.setFromSphericalCoords( 1, THREE.MathUtils.degToRad( 90 - el ), THREE.MathUtils.degToRad( s.azimuth ) );
		this.stars.update( el, s.azimuth, this._cam );
		this.dark = this.stars.dark;

		// one light: the sun by day, the moon by night
		const moonUp = el < - 5.7, day = S( el, - 1.2, 6 ), moon = S( - el, 5.7, 11 );
		this.lightDirection.copy( moonUp ? this.stars.moonDirection : this.sunDirection );
		if ( moonUp ) this.lightColor.copy( this.moonColor ); else { this.atmosphere.sunlight( el, this.lightColor ); const c = this.lightColor, k = 1 / Math.max( c.r, 0.35 ); c.setRGB( ( c.r * k ) ** 0.8, ( c.g * k ) ** 0.8, ( c.b * k ) ** 0.8 ); } // the eye adapts to the dimming; the colour stays
		this.lightIntensity = moonUp ? 1.05 * moon : SUN * day * THREE.MathUtils.lerp( 0.55, 1, S( el, 0, 14 ) );
		u.light.value.copy( this.lightColor ).multiplyScalar( this.lightIntensity );
		if ( this.sun ) { this.sun.color.copy( this.lightColor ); this.sun.intensity = this.lightIntensity; } // for anything that reads them on the CPU
		u.sun.value.copy( this.sunDirection ); this.atmosphere.sunlight( el, u.disc.value ); u.disc.value.multiplyScalar( 420 );

		// air: haze thickens before a storm. After sunset the eye opens up, so twilight is brightened
		au.sun.value.copy( this.sunDirection );
		au.light.value = SUN * THREE.MathUtils.lerp( THREE.MathUtils.lerp( 2.8, 1.5, S( el, 3, 20 ) ), 13, S( - el, - 5, 5 ) ) * ( 1 - S( - el, 9, 16 ) );
		au.rayleigh.value = s.rayleigh; au.mie.value = s.turbidity / 2 * ( 1 + 0.35 * ( n.haze - 1 ) );
		u.night.value = 1 - S( el, - 9, 3 );
		cu.night.value.setRGB( 0.022, 0.038, 0.085 ).multiplyScalar( u.night.value );
		this.thickness = s.haze * n.haze;
		if ( this.haze ) this.haze.uniforms.density.value = this.thickness;

		// clouds
		const cover = THREE.MathUtils.clamp( n.coverage + s.coverage, 0, 1 );
		cu.coverage.value = cover; cu.density.value = n.density * s.density; cu.type.value = n.type; cu.base.value = n.base; cu.thickness.value = n.thickness; cu.wisps.value = n.wisps; cu.dark.value = n.dark;
		cu.lightDir.value.copy( this.lightDirection ); cu.light.value.copy( u.light.value );
		if ( el > - 5.7 && el < 12 ) { // up there the sun sets later: clouds glow after the ground has gone dark

			const c = this.atmosphere.sunlight( el + 2.6, this._c ??= new THREE.Color() ), k = 1 / Math.max( c.r, 0.3 ), hi = SUN * S( el, - 4.5, 3 ) * 0.8, m = S( el, 5, 12 );
			cu.light.value.lerp( c.setRGB( ( c.r * k ) ** 0.85 * hi, ( c.g * k ) ** 0.85 * hi, ( c.b * k ) ** 0.85 * hi ), 1 - m );

		} cu.haze.value = this.thickness * 0.55;
		this.overcast = S( cover, 0.45, 0.9 ) * Math.min( cu.density.value, 1 );
		cu.veil.value = this.overcast;
		u.under.value = 1 + 0.55 * this.overcast; // the eye opens up:  the reflected sky is seen from under the clouds
		this.wind = n.wind * s.wind;

	}

	/** Dawn, dusk and damp: how much mist there is right now, 0..~1.5 */
	mistNow() {

		const s = this.settings, el = s.elevation, n = this.weather.now;
		const morning = s.hour < 12 && s.hour > 2, dawn = S( el, - 9, 0 ) * ( 1 - S( el, 9, 24 ) ), rest = 1 - S( el, - 2, 8 );
		return s.mist * n.mist * ( 0.12 + dawn * ( morning ? 2.6 : 0.9 ) + rest * 0.7 + this.weather.ground.wetness.value * 0.7 ) * ( 1 - S( this.wind, 9, 20 ) * 0.8 );

	}

	update( camera, dt ) {

		this._cam = camera.position;
		const w = this.weather, s = this.settings;
		w.update( dt, Math.max( this.sunDirection.y, 0 ) );
		this._apply( dt );
		this.dome.position.copy( camera.position );
		const angle = this.windAngle ?? 0.4, wx = Math.cos( angle ) * this.wind, wz = Math.sin( angle ) * this.wind;

		if ( this.atmosphere.update( Math.max( camera.position.y, 2 ) ) ) this._envDirty = true;
		// the environment map follows the sun at once, but drifting clouds only every few seconds
		this._envAge += dt;
		const c = this.clouds.u, look = c.coverage.value * 8 + c.dark.value * 4 + c.density.value + this.u.night.value * 4;
		if ( Math.abs( look - ( this._look ?? look ) ) > 0.12 ) this._envDirty = true;
		if ( ( this._envDirty && this._envAge > 0.2 ) || this._envAge > 4 ) { this._look = look; this._environment(); }
		this._look ??= look;

		this.clouds.update( camera, dt, wx * 1.7, wz * 1.7 ); // faster up there
		if ( this.air ) {

			const a = this.air.uniforms;
			a.mist.value = this.mistNow(); a.shafts.value = s.shafts; a.dust.value = 0.6 + 0.5 * w.now.haze; a.sunDir.value.copy( this.lightDirection ); a.sunColor.value.copy( this.u.light.value ); a.skyDim.value = 1 - 0.55 * this.overcast;
			this.air.update( camera, dt, wx, wz );

		}
		const on = s.precipitation && camera.position.y < c.base.value + 200;
		this.precipitation?.update( dt, on ? w.falling : { rain: 0, snow: 0 }, wx, wz );
		this.flash = this.lightning.update( dt, camera, w.now.lightning * S( w.now.coverage, 0.7, 0.9 ) );
		this.u.flash.value = this.flash; if ( this.precipitation ) this.precipitation.u.flash.value = this.flash;

	}

	/**
	 * Post pass: clouds, mist and shafts over the rendered scene. `scenePass` from pass( scene, camera ). Returns a vec3 node.
	 * `color` may replace the pass's own colour, as a function of uv.
	 */
	composite( scenePass, uv = screenUV, color = null ) {

		const depth = scenePass.getTextureNode( 'depth' );
		this.air ??= createAir( { atmosphere: this.atmosphere, clouds: this.clouds, light: this.sun, ground: this.ground ?? {}, depthNode: depth, quality: this.quality } );
		const a = this.air.uniforms, out = scenePass.getTextureNode( 'output' );
		return Fn( () => {

			const c = ( color ? color( uv ) : out.sample( uv ).rgb ).min( 600 ).toVar(); // the sun's disc overflows half floats when it is high; unclamped it turns black
			const z = depth.sample( uv ).x.toVar(), q = a.inv.mul( vec4( uv.x.mul( 2 ).sub( 1 ), uv.y.mul( - 2 ).add( 1 ), z, 1 ) ), dist = select( z.greaterThanEqual( 1 ), 1e6, length( q.xyz.div( q.w ) ) ).toVar();
			c.assign( this.clouds.composite( c, dist, uv ) );
			c.assign( this.air.composite( c, uv, dist ) );
			return c.add( vec3( 0.5, 0.6, 0.8 ).mul( this.u.flash ).mul( 0.02 ) );

		} )();

	}

	resize() { const s = this.renderer.getDrawingBufferSize( new THREE.Vector2() ); this.clouds.resize( s.x, s.y ); }
	setClouds( mode ) { this.clouds.setVolumetric( mode !== 'flat', mode === 'fine' ? 72 : CLOUD_QUALITY[ this.quality ].steps ); }
	cut() { this.clouds.cut(); this._envDirty = true; }

}
