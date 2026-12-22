// Demo: an endless procedural landscape in a Tessendorf FFT ocean, on WebGPU (three.js WebGPURenderer + TSL).
// The ocean lives in src/ocean, the terrain in src/terrain; this file joins them.

import * as THREE from 'three/webgpu';
import { pass, vec4, vec3, float, convertToTexture, max, smoothstep, select, abs, texture } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import WebGPU from 'three/addons/capabilities/WebGPU.js';

import { OceanSimulation, DEFAULT_CASCADES } from './ocean/simulation.js';
import { OceanSampler } from './ocean/sampling.js';
import { createPolarGrid } from './ocean/mesh.js';
import { createWaterMaterial, createWaterUniforms } from './ocean/material.js';
import { BuoyancyProbes } from './ocean/buoyancy.js';
import { FoamField } from './ocean/foam.js';
import { createUnderwaterPass } from './ocean/underwater.js';
import { Sky, SKY_LAYER } from './sky/sky.js';
import { WeatherSound } from './sky/precipitation.js';
import { WEATHER } from './sky/weather.js';
import { createSkyGUI } from './sky/ui.js';
import { connectWeather } from './terrain/material.js';
import { createLighthouse } from './scene/environment.js';
import { FlyControls } from './scene/fly.js';
import { Character } from './scene/character.js';
import { Terrain, QUALITY } from './terrain/terrain.js';
import { TERRAIN_PRESETS } from './terrain/presets.js';
import { terrainBathymetry, groundBody, findHeadland } from './terrain/bridge.js';
import { Debris, loadDebrisAssets } from './debris/debris.js';
import { terrainGround } from './debris/ground.js';
import { createVegetation } from './terrain/vegetation.js';
import { createTerrainGUI } from './terrain/ui.js';
import { Structures, SolidGroup } from './trails/structures.js';
import { createTrailsGUI } from './trails/ui.js';
import { createFloaters } from './scene/floaters.js';
import { createBoat } from './scene/boat.js';
import { Spray } from './scene/splash.js';
import { createGUI, PRESETS } from './ui.js';

// Options come from the address bar too: ?terrain=Alpine&seed=12&quality=medium
export function optionsFromURL( search = location.search ) {

	const q = new URLSearchParams( search ), touch = matchMedia( '(pointer: coarse)' ).matches;
	return { preset: TERRAIN_PRESETS[ q.get( 'terrain' ) ] ? q.get( 'terrain' ) : 'Coastal', seed: q.has( 'seed' ) ? Number( q.get( 'seed' ) ) : null,
		quality: QUALITY[ q.get( 'quality' ) ] ? q.get( 'quality' ) : touch ? 'medium' : 'high', cpuPlacement: q.get( 'placement' ) === 'cpu',
		weather: WEATHER[ q.get( 'weather' ) ] ? q.get( 'weather' ) : null, clouds: [ 'flat', 'volumetric' ].includes( q.get( 'clouds' ) ) ? q.get( 'clouds' ) : null, time: q.has( 'time' ) ? Number( q.get( 'time' ) ) : null };

}

export async function start( container = document.body, { onStatus = () => {}, preset = 'Coastal', seed = null, quality = 'high', terrainConfig = {}, oceanConfig = {}, loop = true, cpuPlacement = false, weather = null, clouds = null, time = null } = {} ) {

	// ------------------------------------------------------------ WebGPU or nothing
	if ( WebGPU.isAvailable() === false ) throw new NoWebGPU( 'This browser does not expose WebGPU (navigator.gpu is missing).' );
	const adapter = await navigator.gpu.requestAdapter( { powerPreference: 'high-performance' } );
	if ( ! adapter ) throw new NoWebGPU( 'WebGPU is present but no GPU adapter is available (it may be blocklisted or disabled).' );

	const renderer = new THREE.WebGPURenderer( { antialias: false, powerPreference: 'high-performance' } );
	await renderer.init();
	if ( renderer.backend.isWebGPUBackend !== true ) throw new NoWebGPU( 'The renderer fell back to WebGL. This demo needs real WebGPU compute.' );

	renderer.setPixelRatio( Math.min( window.devicePixelRatio, 1.5 ) );
	renderer.setSize( container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight );
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.toneMappingExposure = 0.42;
	renderer.shadowMap.enabled = true;
	renderer.shadowMap.type = THREE.PCFShadowMap;
	renderer.setClearColor( 0x000000, 0 ); // clear alpha 0 lets the planar reflection mark empty pixels
	container.appendChild( renderer.domElement );

	const scene = new THREE.Scene();
	const camera = new THREE.PerspectiveCamera( 55, renderer.domElement.width / renderer.domElement.height, 0.1, 60000 );
	camera.layers.enable( SKY_LAYER );
	const HARBOUR = new THREE.Vector2( 128, - 208 ); // where the boat floats; the terrain arranges itself around this spot
	camera.position.set( HARBOUR.x, 6, HARBOUR.y );

	const controls = new OrbitControls( camera, renderer.domElement );
	controls.target.set( HARBOUR.x, 1, HARBOUR.y - 40 );
	controls.enableDamping = true;
	controls.dampingFactor = 0.08;
	controls.maxDistance = 20000;
	controls.update();

	onStatus( 'Building the sky…' );
	const sun = new THREE.DirectionalLight( 0xffffff, 3 );
	sun.castShadow = true; // boat, trees and buildings; the land shades itself through the terrain's own light map
	sun.shadow.mapSize.set( 2048, 2048 );
	sun.shadow.bias = - 0.0004;
	sun.shadow.normalBias = 0.06;
	scene.add( sun, sun.target );
	// phones and tablets get flat clouds; any quality can switch in the panel
	const sky = new Sky( renderer, scene, { sun, quality, volumetric: clouds === null ? quality !== 'low' && ! matchMedia( '(pointer: coarse)' ).matches : clouds !== 'flat', weather: weather ?? 'Partly cloudy' } );
	const hemi = new THREE.HemisphereLight( 0xbfd8ff, 0x2a4b5a, 0.35 );
	scene.add( hemi );

	// ------------------------------------------------------------ terrain
	const current = structuredClone( TERRAIN_PRESETS[ preset ] ); // the working copy the panel edits
	if ( seed !== null ) current.shape.seed = seed;
	const terrain = new Terrain( renderer, { quality, harbour: HARBOUR, config: terrainConfig } );
	connectWeather( terrain.uniforms, sky.weather.ground ); // rain, puddles, snow and high water, for every ground material
	await terrain.load( onStatus );
	await terrain.generate( current, { onStatus, camera: camera.position } );

	// ------------------------------------------------------------ ocean
	onStatus( 'Starting the FFT simulation…' );
	const sim = new OceanSimulation( renderer, { size: oceanConfig.size ?? 256, cascades: DEFAULT_CASCADES, params: { windAngle: Math.PI / 2 + 0.35 } } );
	const bathymetry = terrainBathymetry( terrain );
	const sampler = new OceanSampler( sim, bathymetry );
	sampler.sunVisibility = ( xz ) => terrain.clip.sample( terrain.clip.light, xz ).x.mul( sky.clouds.shadowAt( vec3( xz.x, 0, xz.y ) ) ); // hills and clouds
	const water = createWaterUniforms();
	const foam = new FoamField( renderer, sampler, { resolution: oceanConfig.foam ?? 1024, extent: 320 } );

	const grid = createPolarGrid( { segments: oceanConfig.segments ?? 512, rings: oceanConfig.rings ?? 360, inner: 0.1, radius: 30000 } );
	const envTexture = sky.envTexture; // one texture, repainted as the sky changes
	scene.environmentIntensity = 1.3;

	// one atmosphere for sea, land and everything on it. The ocean's own haze is switched off so it is not applied twice.
	const haze = sky.haze;
	scene.fogNode = haze.fogNode;
	water.fogDensity.value = 0;

	const ocean = new THREE.Mesh( grid.geometry );
	ocean.frustumCulled = false;
	ocean.renderOrder = 10;
	ocean.name = 'Ocean';
	scene.add( ocean );

	let reflectorTarget = null;
	function buildWaterMaterial( planar ) {

		if ( ocean.material && ocean.material.dispose ) ocean.material.dispose();
		const m = createWaterMaterial( sim, sampler, foam, water, envTexture, { planar } );
		if ( reflectorTarget ) { scene.remove( reflectorTarget ); reflectorTarget = null; }
		const refl = m.userData.reflector;
		if ( refl ) {

			// the mirror plane is y = 0; its camera skips the sky layer, so empty pixels keep alpha 0
			reflectorTarget = refl.target;
			reflectorTarget.rotation.x = - Math.PI / 2;
			scene.add( reflectorTarget );
			const vc = camera.clone();
			vc.layers.set( 0 );
			refl.reflector.virtualCameras.set( camera, vc );

		}
		ocean.material = m;
		m.fog = true;

	}
	buildWaterMaterial( true );

	// rocks and debris come before the land's material, which shades the ground around them
	onStatus( 'Scattering stones…' );
	const debris = await loadDebrisAssets().then( ( a ) => new Debris( renderer, terrainGround( renderer, terrain ), a, { quality, cpu: cpuPlacement } ) ).catch( ( e ) => { console.warn( 'Rocks and debris failed to load', e ); return null; } );
	if ( debris ) { terrain.contact = ( xz ) => debris.contact( xz ); scene.add( debris.group ); }

	// land
	const land = terrain.createMesh( { water } );
	scene.add( land );
	scene.add( terrain.createRivers( { water } ) );
	const vegetation = await createVegetation( renderer, terrain, { onStatus, quality, debris, clouds: sky.clouds } );
	scene.add( vegetation.group );
	const structures = new Structures( scene, { weather: sky.weather.ground, light: ( xz ) => terrain.clip.sample( terrain.clip.light, xz ).xy } ); // bridges, signs, fences
	const lighthouse = createLighthouse();
	scene.add( lighthouse );

	// what the sky needs to know about the land: where it is, where mist gathers, and what shelters it
	const { clip, region } = terrain, broad = Math.max( 0, Math.round( Math.log2( 28 / clip.t0 ) ) );
	sky.setGround( {
		height: ( xz ) => clip.sample( clip.attr, xz ).z,
		sun: ( xz ) => clip.sample( clip.light, xz ).x,
		surface: ( xz ) => clip.sample( clip.attr, xz ).w,
		canopy: vegetation.canopy,
		mist( xz ) { // hollows a hundred metres wide, river valleys, and the shore

			const lv = max( float( broad ), clip.u.floorLevel.ceil() ), a = clip.fetch( clip.attr, xz, lv ), k = clip.fetch( clip.mask, xz, lv ).x, uv = region.uv( xz );
			const flow = texture( region.aux, uv ).level( 0 ).x.mul( region.u.active ).mul( select( max( abs( uv.x.sub( 0.5 ) ), abs( uv.y.sub( 0.5 ) ) ).lessThan( 0.499 ), 1, 0 ) );
			return smoothstep( 0.49, 0.57, k ).add( smoothstep( 0.26, 0.42, flow ).mul( 0.9 ) ).add( smoothstep( 9, 0, a.z ).mul( 0.4 ) ).add( 0.06 ).min( 1.4 ).mul( smoothstep( 0.9, 0.35, a.xy.length() ) );

		},
	} );

	// floating objects
	const probes = new BuoyancyProbes( renderer, sampler, 128 );
	const cameraProbe = probes.allocate( 1 );
	const floaters = createFloaters( scene, probes, new THREE.Vector3( HARBOUR.x, 0, HARBOUR.y ) );
	for ( const b of floaters.bodies ) groundBody( b, terrain );
	onStatus( 'Loading the boat…' );
	// the speedboat (see CREDITS.md); falls back to the simple built-in boat if it cannot load
	const gltf = new GLTFLoader();
	// load embedded textures as images, not with fetch( blob: ), which hosted pages may block
	gltf.register( ( parser ) => { parser.textureLoader = new THREE.TextureLoader( parser.options.manager ); return { name: 'image-textures' }; } );
	const boatModel = await gltf.loadAsync( new URL( '../assets/speedboat.glb', import.meta.url ).href ).catch( ( e ) => { console.warn( 'Boat model failed to load, using the built-in boat', e ); return null; } );
	const spray = new Spray( scene, water, envTexture );
	const boat = createBoat( scene, probes, foam, new THREE.Vector3( 118, 0, - 196 ), 0.85, boatModel, spray );
	groundBody( boat.body, terrain, { bottom: 0.45, friction: 0.7 } );

	onStatus( 'Loading the character…' );
	const character = await Character.load( scene, terrain, probes );
	character.solids = new SolidGroup( debris ? debris.colliders : { ground: ( x, z ) => terrain.height( x, z, - 100 ), resolve: () => false }, structures.walk );
	character.bindInput( renderer.domElement, camera );

	// driving: the camera keeps its offset from the boat (you can still orbit around it), and eases back
	// behind the boat whenever you are not dragging
	let userOrbiting = false;
	controls.addEventListener( 'start', () => { userOrbiting = true; } );
	controls.addEventListener( 'end', () => { userOrbiting = false; } );
	const lastBoat = new THREE.Vector3();
	function chaseOffset( out ) {

		const f = new THREE.Vector3( 1, 0, 0 ).applyQuaternion( boat.object.quaternion );
		f.y = 0; f.normalize();
		return out.copy( boat.object.position ).addScaledVector( f, - 12 ).add( new THREE.Vector3( 0, 3.8, 0 ) );

	}

	const fly = new FlyControls( camera, renderer.domElement, ( x, z ) => terrain.height( x, z, - 100 ) );

	// ------------------------------------------------------------ places to look from, worked out from the land itself
	const view = { start: null, beach: null, aerial: null, summit: null, valley: null, river: null, trail: null, bridge: null };
	async function survey() {

		const d = terrain.landDirection, side = new THREE.Vector2( - d.y, d.x ), H = ( x, z ) => terrain.height( x, z, - 50 );
		const at = ( f, s ) => new THREE.Vector2( HARBOUR.x + d.x * f + side.x * s, HARBOUR.y + d.y * f + side.y * s );
		const make = ( p, y, t, ty ) => ( { pos: new THREE.Vector3( p.x, y, p.y ), target: new THREE.Vector3( t.x, ty, t.y ) } );
		// start: just behind the boat, looking at the coast
		view.start = make( at( - 34, 10 ), 7.5, at( 60, - 6 ), 9 );
		// beach: walk from the harbour towards land until the ground is just dry, then look along the shore
		let shore = 300;
		while ( shore < 2500 && H( at( shore, 0 ).x, at( shore, 0 ).y ) < 1.4 ) shore += 4;
		const b = at( shore, 0 );
		view.beach = make( b, H( b.x, b.y ) + 2.2, at( shore + 14, 60 ), H( b.x, b.y ) + 5 );
		view.aerial = make( at( - 900, - 900 ), 620, at( 1700, 200 ), 60 );
		// summit: the highest loaded ground within 4 km
		let top = { h: - 1 };
		for ( let f = - 500; f < 4500; f += 60 ) for ( let s = - 2600; s < 2600; s += 60 ) { const p = at( f, s ), h = H( p.x, p.y ); if ( h > top.h ) top = { h, p, f, s }; }
		const back = top.p.clone().sub( at( 0, 0 ) ).normalize();
		view.summit = make( top.p.clone().addScaledVector( back, 170 ).addScaledVector( side, 90 ), top.h + 75, at( 300, 0 ), 0 );
		// valley: low, gentle ground inland with high ground around it
		let val = { s: - 1e9 };
		for ( let f = shore + 250; f < shore + 2600; f += 70 ) for ( let s = - 1500; s < 1500; s += 70 ) {

			const p = at( f, s ), h = H( p.x, p.y ); if ( h < 8 || h > 260 ) continue;
			let hi = 0; for ( let k = 0; k < 8; k ++ ) hi = Math.max( hi, H( p.x + Math.cos( k * 0.785 ) * 700, p.y + Math.sin( k * 0.785 ) * 700 ) );
			const sl = Math.hypot( H( p.x + 20, p.y ) - H( p.x - 20, p.y ), H( p.x, p.y + 20 ) - H( p.x, p.y - 20 ) ) / 40, sc = Math.min( hi - h, 420 ) - sl * 1500;
			if ( sc > val.s ) { let hp = null, hh = - 1; for ( let k = 0; k < 16; k ++ ) { const q = new THREE.Vector2( p.x + Math.cos( k * 0.39 ) * 700, p.y + Math.sin( k * 0.39 ) * 700 ), v = H( q.x, q.y ); if ( v > hh ) { hh = v; hp = q; } } val = { s: sc, p, h, hp, hh }; }

		}
		view.valley = val.p ? make( val.p, val.h + 45, val.hp, val.h + ( val.hh - val.h ) * 0.3 ) : view.beach;
		// river: in the stream, a little above the water, looking up it
		const r = await terrain.findRiver();
		view.river = r ? { pos: new THREE.Vector3( r.x, r.y + 1.9, r.z ), target: new THREE.Vector3( r.tx, r.ty + 0.6, r.tz ) } : null;
		// lighthouse
		const l = terrain.trails?.places.find( ( p ) => p.lighthouse )?.lighthouse ?? findHeadland( terrain ); // where the path leads, if one does
		lighthouse.visible = !! l;
		if ( l ) lighthouse.position.set( l.x, terrain.height( l.x, l.z ) - 1.2, l.z );
		surveyTrails();

	}

	// bridges, signs and fences for the paths, a jetty at the landing, and two places to look at them from
	function surveyTrails() {

		const T = terrain.trails; view.trail = view.bridge = null;
		if ( ! T ) return;
		const land = T.land, p = T.places[ 0 ]; let jetty = null;
		if ( T.lines.length && p ) {

			// straight out to sea, whichever way gets deep first
			for ( let k = 0; k < 32; k ++ ) {

				const dx = Math.cos( k / 16 * Math.PI ), dz = Math.sin( k / 16 * Math.PI ); let a = 0; while ( a < 60 && land.height( p.x + dx * a, p.z + dz * a ) > 1.25 ) a += 1;
				let b = a; while ( b < a + 60 && land.height( p.x + dx * b, p.z + dz * b ) > - 2.6 ) b += 1;
				if ( a < 60 && b < a + 60 && ( ! jetty || a + b < jetty.s ) ) jetty = { s: a + b, x: p.x + dx * Math.max( a - 3, 0 ), z: p.z + dz * Math.max( a - 3, 0 ), dx, dz, length: Math.min( b - a + 7, 46 ), y: 1.75 };

			}

		}
		structures.build( T, { seed: current.shape.seed, treeLine: current.biome.treeLine, jetty } );
		const eye = ( L, i, back, up, ahead ) => { const n = L.points.length - 1, a = L.points[ Math.max( 0, Math.min( n, i - back ) ) ], b = L.points[ Math.max( 0, Math.min( n, i + ahead ) ) ], j = Math.max( 0, Math.min( n, i - back ) ), k = Math.max( 0, Math.min( n, i + ahead ) ); return { pos: new THREE.Vector3( a[ 0 ], L.y[ j ] + up, a[ 1 ] ), target: new THREE.Vector3( b[ 0 ], L.y[ k ] + 0.6, b[ 1 ] ) }; };
		if ( T.lines.length ) { const L = T.lines[ 0 ]; view.trail = eye( L, 0, 0, 1.9, 12 ); }
		const c = [ ...T.crossings ].sort( ( a, b ) => ( b.kind === 'bridge' ) - ( a.kind === 'bridge' ) || b.span - a.span )[ 0 ];
		if ( c ) { const ux = ( c.B[ 0 ] - c.A[ 0 ] ) / c.span, uz = ( c.B[ 1 ] - c.A[ 1 ] ) / c.span, x = c.A[ 0 ] - ux * 6 - uz * 1.6, z = c.A[ 1 ] - uz * 6 + ux * 1.6; /* on the path, where no tree can stand in the way */ view.bridge = { pos: new THREE.Vector3( x, Math.max( land.height( x, z ), c.ya ) + 2, z ), target: new THREE.Vector3( ( c.A[ 0 ] + c.B[ 0 ] ) / 2, ( c.ya + c.yb ) / 2, ( c.A[ 1 ] + c.B[ 1 ] ) / 2 ) }; }
		trailsUI?.refreshInfo();

	}
	let trailsUI = null;

	// ------------------------------------------------------------ post: underwater + bloom
	const pipeline = new THREE.RenderPipeline( renderer );
	const scenePass = pass( scene, camera );
	const depth = scenePass.getTextureNode( 'depth' );
	// order: scene → clouds → mist and sun shafts → underwater → bloom
	const underwater = createUnderwaterPass( sampler, water, { sample: ( uv ) => vec4( sky.composite( scenePass, uv ), 1 ) }, depth );
	sky.resize();
	const graded = convertToTexture( underwater.node );
	const glow = bloom( graded, 0.25, 0.35, 1.4 );
	const post = { bloom: true };
	const setOutput = () => {

		pipeline.outputNode = post.bloom ? graded.add( glow ) : graded;
		pipeline.needsUpdate = true;

	};
	setOutput();

	// ------------------------------------------------------------ state shared with the GUI
	let snapToSurface = 0;
	const state = {
		sim, foam, water, sky, weather: sky.weather, sampler, terrain, vegetation, debris, haze, current, view, fly, character, floaters, underwater, camera, controls, glow, post,
		planar: true,
		setPlanar( v ) { this.planar = v; buildWaterMaterial( v ); },
		setBloom( v ) { post.bloom = v; setOutput(); },
		mode: 'orbit',
		exposure: 0.42,
		applySun,
		setMode( mode ) { // orbit, fly, walk

			if ( this.driving && mode !== 'orbit' ) this.setDriving( false );
			this.mode = mode;
			controls.enabled = mode === 'orbit';
			fly.set( mode === 'fly' ? mode : null );
			if ( mode === 'walk' ) {

				// carry on where the character was left, unless you have gone somewhere else since
				const c = camera.position, d = camera.getWorldDirection( new THREE.Vector3() ), p = character.position;
				if ( ! character.placed || Math.hypot( p.x - c.x, p.z - c.z ) > 150 ) {

					// on the ground you are looking at, or the nearest dry land, or the harbour's beach
					const hit = terrain.queries.raycast( c, d, 600 ), b = view.beach.pos;
					const spot = ( hit !== null && character.findSpot( c.x + d.x * hit, c.z + d.z * hit, 60 ) ) || character.findSpot( c.x, c.z ) || character.findSpot( b.x, b.z, 1500 ) || b;
					character.place( spot.x, spot.z, Math.atan2( d.x, d.z ) );

				}

			}
			character.setActive( mode === 'walk' );
			this.onMode?.( this );
			if ( mode === 'orbit' && ! this.driving ) controls.target.copy( camera.position ).addScaledVector( camera.getWorldDirection( new THREE.Vector3() ), 40 );

		},
		goTo( v ) {

			if ( ! v ) return;
			if ( this.driving ) this.setDriving( false );
			snapToSurface = 0;
			if ( this.mode !== 'orbit' ) this.setMode( 'orbit' );
			camera.position.copy( v.pos ); controls.target.copy( v.target );
			sky.cut();

		},
		// `hours` drives the sun along an arc that crosses the preset's own sunny side at the preset's own height
		time: 9,
		dayMinutes: 0,
		sunSide: 0,
		setTime( hours ) {

			this.time = ( hours + 24 ) % 24;
			sky.setSun( 57 * Math.sin( ( this.time - 6 ) / 12 * Math.PI ), this.sunSide + ( this.time - this.sunRef ) * 13, this.time );

		},
		sunRef: 9,
		applyPresetSky() {

			const s = current.sky, d = terrain.landDirection, look = THREE.MathUtils.radToDeg( Math.atan2( d.x, d.y ) );
			this.sunSide = ( look + current.sunSide + 720 ) % 360;
			this.sunRef = 6 + 12 / Math.PI * Math.asin( Math.min( 1, s.elevation / 57 ) );
			sky.settings.turbidity = s.turbidity; sky.settings.rayleigh = 0.7 + 0.2 * s.rayleigh; sky.settings.haze = current.haze / 24000;
			this.setTime( time ?? this.sunRef );

		},
		// the weather's wind also raises the sea. Turn it off to set the waves by hand
		linkSea: true,
		_seaClock: 0,
		weatherToSea( dt ) {

			this._seaClock += dt;
			if ( ! this.linkSea || this._seaClock < 0.5 ) return; // a new wave spectrum twice a second is plenty
			this._seaClock = 0;
			const w = Math.round( Math.max( sky.wind, 2.5 ) * 4 ) / 4;
			if ( w === sim.params.windSpeed ) return;
			const k = THREE.MathUtils.smoothstep( w, 4, 20 );
			sim.setParams( { windSpeed: w, fetch: THREE.MathUtils.lerp( 60, 420, k * k ), choppiness: THREE.MathUtils.lerp( 0.7, 1.15, k ), foamThreshold: THREE.MathUtils.lerp( 0.57, 0.76, k ), foamDecay: THREE.MathUtils.lerp( 0.45, 0.82, k ) } );
			hud.refreshStats();

		},
		async regenerate( resetView = false ) {

			const box = document.getElementById( 'status' );
			const say = ( t ) => { if ( box ) { box.classList.remove( 'hidden' ); box.classList.add( 'busy' ); box.textContent = t; } };
			await terrain.generate( current, { onStatus: say, camera: resetView ? new THREE.Vector3( HARBOUR.x, 6, HARBOUR.y ) : camera.position } );
			if ( box ) { box.classList.add( 'hidden' ); box.classList.remove( 'busy' ); }
			await afterGenerate( resetView );

		},
		async rebuildTrails() {

			const box = document.getElementById( 'status' ), say = ( t ) => { if ( box ) { box.classList.remove( 'hidden' ); box.classList.add( 'busy' ); box.textContent = t; } };
			if ( await terrain.rebuildTrails( camera.position, say ) ) { surveyTrails(); vegetation.regenerate( current ); debris?.refresh(); if ( character.placed ) character.position.y = Math.max( character.position.y, terrain.height( character.position.x, character.position.z ) ); }
			if ( box ) { box.classList.add( 'hidden' ); box.classList.remove( 'busy' ); }

		},
		trailView() { this.goTo( view.trail ?? view.beach ); },
		bridgeView() { this.goTo( view.bridge ?? view.trail ?? view.river ); },
		resetCamera() { this.goTo( view.start ); },
		beachView() { this.goTo( view.beach ); },
		summitView() { this.goTo( view.summit ); },
		riverView() { this.goTo( view.river ?? view.valley ); },
		valleyView() { this.goTo( view.valley ); },
		aerialView() { this.goTo( view.aerial ); },
		underwaterView() {

			// halfway from the harbour to the shore, near the bottom, looking up at Snell's window
			const d = terrain.landDirection;
			let r = 60; while ( r < 2000 && terrain.height( HARBOUR.x + d.x * r, HARBOUR.y + d.y * r, - 50 ) < - 7 ) r += 5;
			const x = HARBOUR.x + d.x * ( r - 5 ), z = HARBOUR.y + d.y * ( r - 5 ), h = terrain.height( x, z, - 8 );
			this.goTo( { pos: new THREE.Vector3( x, Math.min( h + 2.2, - 2.5 ), z ), target: new THREE.Vector3( x + d.x * 14, - 1.2, z + d.y * 14 ) } );

		},
		waterlineView() {

			// put the camera exactly at the current surface height so the frame is split by the waterline
			const d = terrain.landDirection;
			this.goTo( { pos: new THREE.Vector3( HARBOUR.x + d.x * 20, 0, HARBOUR.y + d.y * 20 ), target: new THREE.Vector3( HARBOUR.x + d.x * 120, 2, HARBOUR.y + d.y * 120 ) } );
			snapToSurface = 12; // for the next frames, follow the probe under the camera

		},
		boat,
		driving: false,
		setDriving( v ) {

			if ( v && this.mode !== 'orbit' ) this.setMode( 'orbit' );
			this.driving = v;
			this.onMode?.( this );
			boat.setDriving( v );
			snapToSurface = 0;
			if ( v ) {

				chaseOffset( camera.position );
				controls.target.copy( boat.object.position ).add( new THREE.Vector3( 0, 1.2, 0 ) );
				lastBoat.copy( boat.object.position );
				controls.maxDistance = 60;

			} else controls.maxDistance = 20000;
			hud.refresh?.();

		},
		toggleDriving() { this.setDriving( ! this.driving ); },
		resetBoat() { boat.reset(); if ( this.driving ) this.setDriving( true ); },
	};
	// The sky decides the light (sun by day, moon by night, dimmer under cloud); this passes it on to what does its own lighting
	function applySun() {

		const el = sky.sunDirection.y, L = sky.lightDirection, day = sky.lightIntensity;
		water.sunDirection.value.copy( L );
		water.sunColor.value.copy( sky.lightColor ).multiplyScalar( day / 9 * ( 1 - 0.92 * sky.overcast ) ); // no sunlight inside the water under a closed sky
		renderer.toneMappingExposure = state.exposure * THREE.MathUtils.lerp( 1.3, 0.72, THREE.MathUtils.smoothstep( el, 0.1, 0.7 ) ) * ( 1 + sky.dark * 0.75 ) * ( 1 + sky.overcast * 1.25 ); // the eye adapts
		hemi.intensity = ( 0.25 + 0.5 * THREE.MathUtils.clamp( el * 2, 0, 1 ) ) * ( 1 - 0.35 * sky.overcast ) + sky.flash * 1.4;
		hemi.color.setHex( 0xbfd8ff ).lerp( nightColor, sky.dark );
		terrain.setSun( L );
		vegetation.setSun?.( L, sky.lightColor, day );

	}
	const nightColor = new THREE.Color( 0.06, 0.1, 0.22 );

	async function afterGenerate( resetView ) {

		state.applyPresetSky();
		await terrain.queries.sync( camera.position );
		await survey();
		vegetation.regenerate( current );
		state.matchDebris?.();
		debris?.setExclusions( lighthouse.visible ? [ { x: lighthouse.position.x, z: lighthouse.position.z, r: 7 } ] : [] );
		character.placed = false; character.root.visible = false;
		if ( state.mode === 'walk' ) state.setMode( 'walk' ); else if ( resetView ) state.goTo( view.start );
		boat.reset(); floaters.reset();

	}

	const hud = createGUI( state );
	const landUI = createTerrainGUI( hud.gui, state );
	if ( terrain.trails ) trailsUI = createTrailsGUI( landUI, terrain.trails, structures, () => state.rebuildTrails() );
	const weatherUI = createSkyGUI( hud.gui, sky, { onWeather() { state.linkSea = true; hud.gui.controllersRecursive().forEach( ( c ) => c.updateDisplay() ); } } );
	weatherUI.add( state, 'linkSea' ).name( 'Wind raises the sea' ).listen();
	// what people reach for first goes on top
	const folder = ( t ) => hud.gui.folders.find( ( f ) => f._title === t ).domElement;
	hud.gui.$children.prepend( weatherUI.domElement, folder( 'Time of day' ), folder( 'Clouds & air' ) );

	// rain and thunder share the boat's volume and mute, and like all sound wait for a first tap or key
	const voice = new WeatherSound( () => {

		const b = boat.sound; if ( ! b.ctx ) return null;
		if ( ! voice.out ) { voice.out = b.ctx.createGain(); voice.out.connect( b.ctx.destination ); }
		voice.out.gain.value = b.muted ? 0 : b.volume;
		return { ctx: b.ctx, out: voice.out, noise: b.pink };

	} );
	const wake = () => boat.sound.start();
	addEventListener( 'pointerup', wake, { once: true } ); addEventListener( 'keydown', wake, { once: true } );
	sky.lightning.onStrike.push( ( d ) => voice.thunder( d ) );
	if ( matchMedia( '(pointer: coarse)' ).matches || innerWidth < 800 ) hud.gui.close(); // leave the screen to the controls
	await afterGenerate( true );

	// ------------------------------------------------------------ resize + loop
	const onResize = () => {

		const w = container.clientWidth || window.innerWidth, h = container.clientHeight || window.innerHeight;
		renderer.setSize( w, h );
		camera.aspect = w / h;
		camera.updateProjectionMatrix();
		sky.resize();

	};
	window.addEventListener( 'resize', onResize );
	window.addEventListener( 'keydown', ( e ) => {

		if ( e.code === 'KeyB' && ! e.repeat && ! ( e.target && /INPUT|SELECT/.test( e.target.tagName ) ) ) state.toggleDriving();
		if ( e.code === 'KeyF' && ! e.repeat && ! ( e.target && /INPUT|SELECT/.test( e.target.tagName ) ) ) state.setMode( state.mode === 'fly' ? 'orbit' : 'fly' );
		if ( e.code === 'KeyG' && ! e.repeat && ! ( e.target && /INPUT|SELECT/.test( e.target.tagName ) ) ) state.setMode( state.mode === 'walk' ? 'orbit' : 'walk' );

	} );

	const timer = new THREE.Timer();
	timer.connect( document );
	let skyClock = 0;
	let frames = 0, fpsTime = 0, fps = 0;

	function frame() {

		timer.update();
		step( Math.min( timer.getDelta(), 0.1 ) );

	}

	function step( dt ) {

		if ( controls.enabled ) controls.update();
		fly.update( dt );
		character.update( dt, camera );
		if ( state.dayMinutes > 0 && ! terrain.busy ) {

			skyClock += dt;
			state.time = ( state.time + dt / 60 / state.dayMinutes * 24 ) % 24;
			if ( skyClock > 0.1 ) { skyClock = 0; state.setTime( state.time ); }

		}

		// keep the camera out of the ground, and pull the near plane in only when something is close
		const ground = terrain.height( camera.position.x, camera.position.z, - 100 );
		const gap = state.mode === 'walk' ? 0.3 : 1.1;
		if ( camera.position.y < ground + gap ) camera.position.y = ground + gap;
		const near = THREE.MathUtils.clamp( ( camera.position.y - Math.max( ground, 0 ) ) * 0.06, 0.1, state.mode === 'walk' ? 0.4 : 6 );
		if ( Math.abs( near / camera.near - 1 ) > 0.1 ) { camera.near = near; camera.updateProjectionMatrix(); }
		camera.updateMatrixWorld();

		sky.windAngle = sim.params.windAngle;
		sky.update( camera, dt );
		applySun();
		state.weatherToSea( dt );
		voice.update( sky.precipitation.rain.visible ? sky.weather.falling.rain : 0 );
		terrain.update( camera, dt );
		vegetation.setWind?.( state.linkSea ? sky.wind : sim.params.windSpeed, sim.params.windAngle );
		vegetation.wantCanopy = sky.precipitation.rain.visible || sky.precipitation.snow.visible;
		vegetation.update( camera, dt );
		structures.update( camera );
		debris?.update( camera, character.active ? character.position : null );

		// ocean grid follows the camera; it widens with altitude so high views keep detail where it is visible
		water.gridCenter.value.set( camera.position.x, camera.position.z );
		water.gridScale.value = THREE.MathUtils.clamp( Math.abs( camera.position.y ) / 6, 1, 40 );
		water.waveHeightRef.value = Math.max( hud.Hs, 0.2 );

		sim.update( dt );
		foam.update( dt, camera.position, sim.params );
		probes.set( cameraProbe, camera.position.x, camera.position.z );
		if ( snapToSurface > 0 && probes.ready ) {

			const dy = probes.height( cameraProbe ) - camera.position.y;
			camera.position.y += dy;
			controls.target.y += dy;
			snapToSurface --;

		}
		probes.update( sim.time );
		floaters.update( dt );
		boat.update( dt );
		boat.writeWake( water );
		spray.update( dt, Math.cos( sim.params.windAngle ) * sim.params.windSpeed * 0.4, Math.sin( sim.params.windAngle ) * sim.params.windSpeed * 0.4 );
		for ( let i = 0; i < 2; i ++ ) boat.body.update( dt / 2 );
		if ( state.driving ) {

			const delta = boat.object.position.clone().sub( lastBoat );
			camera.position.add( delta );
			controls.target.copy( boat.object.position ).add( new THREE.Vector3( 0, 1.2, 0 ) );
			if ( ! userOrbiting && Math.abs( boat.state.speed ) > 0.8 ) {

				const want = chaseOffset( new THREE.Vector3() );
				camera.position.lerp( want, 1 - Math.exp( - dt * 1.2 ) );

			}
			lastBoat.copy( boat.object.position );

		}

		// shadow map around what the camera looks at, moved in whole texels so edges do not crawl
		const reach = THREE.MathUtils.clamp( ( camera.position.y - Math.max( ground, 0 ) ) * 1.6, state.mode === 'walk' ? 32 : 70, 420 );
		if ( Math.abs( reach / sun.shadow.camera.right - 1 ) > 0.15 ) { const c = sun.shadow.camera; c.left = c.bottom = - reach; c.right = c.top = reach; c.near = 1; c.far = 2400; c.updateProjectionMatrix(); }
		const ahead = camera.getWorldDirection( new THREE.Vector3() ).setY( 0 ).normalize().multiplyScalar( sun.shadow.camera.right * 0.7 ), step = sun.shadow.camera.right / 64;
		sun.target.position.set( Math.round( ( camera.position.x + ahead.x ) / step ) * step, 0, Math.round( ( camera.position.z + ahead.z ) / step ) * step );
		sun.target.position.y = Math.max( terrain.height( sun.target.position.x, sun.target.position.z, 0 ), 0 );
		sun.position.copy( sun.target.position ).addScaledVector( sky.lightDirection, 1200 );

		camera.updateMatrixWorld();
		underwater.uniforms.projectionInverse.value.copy( camera.projectionMatrixInverse );
		underwater.uniforms.cameraWorld.value.copy( camera.matrixWorld );

		pipeline.render();

		frames ++; fpsTime += dt;
		if ( fpsTime > 0.5 ) { fps = frames / fpsTime; frames = 0; fpsTime = 0; hud.setFps( fps, probes.ready ? camera.position.y - probes.height( cameraProbe ) : null, state.driving ? boat.state.speed : null ); }

	}

	// the four ways to be here
	const bar = document.createElement( 'div' );
	bar.className = 'modes';
	bar.innerHTML = [ [ 'orbit', 'Look' ], [ 'walk', 'Walk' ], [ 'fly', 'Fly' ], [ 'boat', 'Boat' ] ].map( ( [ m, t ] ) => `<button data-m="${ m }">${ t }</button>` ).join( '' );
	container.appendChild( bar );
	bar.addEventListener( 'click', ( e ) => {

		const m = e.target.dataset.m;
		if ( ! m ) return;
		e.target.blur(); // so Space jumps instead of pressing the button again
		if ( m === 'boat' ) { if ( ! state.driving ) state.setDriving( true ); } else { if ( state.driving ) state.setDriving( false ); if ( state.mode !== m ) state.setMode( m ); }

	} );
	state.onMode = () => bar.querySelectorAll( 'button' ).forEach( ( b ) => b.setAttribute( 'aria-pressed', b.dataset.m === ( state.driving ? 'boat' : state.mode ) ) );
	state.onMode();

	if ( loop ) renderer.setAnimationLoop( frame );
	return { renderer, scene, camera, controls, sim, foam, boat, spray, terrain, vegetation, debris, character, sky, structures, state, frame, step, pipeline, probes, floaters, hud, PRESETS };

}

export class NoWebGPU extends Error {}
