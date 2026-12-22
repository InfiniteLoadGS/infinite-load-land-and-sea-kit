// lil-gui controls, presets and the small readout in the corner.

import * as THREE from 'three/webgpu';
import { GUI } from 'three/addons/libs/lil-gui.module.min.js';
import { jonswapParams, GRAVITY } from './ocean/spectrum.js';

export const PRESETS = {
	Calm: {
		ocean: { windSpeed: 3.5, fetch: 25, gamma: 3.3, choppiness: 0.6, foamThreshold: 0.55, foamGain: 3, foamDecay: 0.4, spreading: 0 },
		water: { roughness: 0.03, sssStrength: 1.0, absorption: [ 0.38, 0.06, 0.035 ], scatter: [ 0.01, 0.075, 0.11 ] },
	},
	Breeze: {
		ocean: { windSpeed: 7, fetch: 80, gamma: 3.3, choppiness: 0.85, foamThreshold: 0.6, foamGain: 3, foamDecay: 0.5, spreading: 0 },
		water: { roughness: 0.04, sssStrength: 1.2, absorption: [ 0.42, 0.075, 0.04 ], scatter: [ 0.012, 0.075, 0.11 ] },
	},
	Moderate: {
		ocean: { windSpeed: 12, fetch: 220, gamma: 3.3, choppiness: 1.0, foamThreshold: 0.63, foamGain: 3, foamDecay: 0.6, spreading: 0 },
		water: { roughness: 0.05, sssStrength: 1.3, absorption: [ 0.45, 0.085, 0.05 ], scatter: [ 0.014, 0.07, 0.095 ] },
	},
	Storm: {
		ocean: { windSpeed: 21, fetch: 600, gamma: 3.3, choppiness: 1.15, foamThreshold: 0.78, foamGain: 3, foamDecay: 0.85, spreading: 0 },
		water: { roughness: 0.07, sssStrength: 0.9, absorption: [ 0.5, 0.12, 0.1 ], scatter: [ 0.02, 0.055, 0.065 ] },
	},
};

export function createGUI( state ) {

	const { sim, water, sampler, floaters, terrain, underwater, glow } = state;
	const gui = new GUI( { title: 'World' } );
	const p = sim.params;

	// readout
	const hud = document.createElement( 'div' );
	hud.className = 'hud';
	document.body.appendChild( hud );
	const out = { Hs: 0, Tp: 0, fps: 0, depth: null, speed: null };
	const refreshStats = () => {

		out.Hs = sim.significantWaveHeight();
		const wp = p.type === 0 ? jonswapParams( p.windSpeed, p.fetch ).peakOmega : 0.877 * GRAVITY / p.windSpeed;
		out.Tp = 2 * Math.PI / wp;
		out.Lp = 2 * Math.PI * GRAVITY / ( wp * wp );
		drawHud();

	};
	const drawHud = () => {

		const d = out.depth;
		const sp = out.speed === null ? '' : `<span class="spd">${ Math.abs( out.speed * 1.94384 ).toFixed( 0 ) }<small> kn</small></span>`;
		hud.innerHTML = sp + `<b>${ out.fps.toFixed( 0 ) }</b> fps &nbsp;·&nbsp; wind ${ p.windSpeed.toFixed( 1 ) } m/s<br>` +
			`H<sub>s</sub> ${ out.Hs.toFixed( 2 ) } m &nbsp;·&nbsp; T<sub>p</sub> ${ out.Tp.toFixed( 1 ) } s &nbsp;·&nbsp; λ<sub>p</sub> ${ out.Lp.toFixed( 0 ) } m` +
			( d === null ? '' : `<br>camera ${ d >= 0 ? d.toFixed( 1 ) + ' m above' : ( - d ).toFixed( 1 ) + ' m below' } the surface` );

	};

	// --- presets
	const presetState = { preset: 'From the weather' };
	const applyPreset = ( name ) => {

		if ( name === 'From the weather' ) { state.linkSea = true; return; }
		const pr = PRESETS[ name ];
		sim.setParams( pr.ocean );
		water.roughness.value = pr.water.roughness;
		water.sssStrength.value = pr.water.sssStrength;
		water.absorption.value.setRGB( ...pr.water.absorption );
		water.scatterColor.value.setRGB( ...pr.water.scatter );
		state.linkSea = false; // set by hand from now on
		gui.controllersRecursive().forEach( ( c ) => c.updateDisplay() );
		refreshStats();

	};
	gui.add( presetState, 'preset', [ 'From the weather', ...Object.keys( PRESETS ) ] ).name( 'Sea' ).onChange( applyPreset );

	// --- wind and spectrum
	const wind = gui.addFolder( 'Wind & spectrum' ).close();
	const windUI = { direction: THREE.MathUtils.radToDeg( p.windAngle ) };
	const set = ( k ) => ( v ) => { sim.setParams( { [ k ]: v } ); refreshStats(); };
	wind.add( p, 'windSpeed', 0.5, 30, 0.1 ).name( 'Wind speed (m/s)' ).onChange( ( v ) => { state.linkSea = false; set( 'windSpeed' )( v ); } );
	wind.add( windUI, 'direction', 0, 360, 1 ).name( 'Wind direction (°)' ).onChange( ( v ) => set( 'windAngle' )( THREE.MathUtils.degToRad( v ) ) );
	wind.add( p, 'fetch', 1, 1000, 1 ).name( 'Fetch (km)' ).onChange( set( 'fetch' ) );
	wind.add( p, 'type', { JONSWAP: 0, Phillips: 1 } ).name( 'Spectrum' ).onChange( ( v ) => set( 'type' )( Number( v ) ) );
	wind.add( p, 'gamma', 1, 7, 0.1 ).name( 'JONSWAP γ' ).onChange( set( 'gamma' ) );
	wind.add( p, 'spreading', { 'Donelan-Banner': 0, 'cos-2s': 1 } ).name( 'Spreading' ).onChange( ( v ) => set( 'spreading' )( Number( v ) ) );
	wind.add( p, 'spreadS', 1, 40, 0.5 ).name( 'cos-2s exponent s' ).onChange( set( 'spreadS' ) );
	wind.add( p, 'capillary' ).name( 'Capillary term' ).onChange( set( 'capillary' ) );
	wind.add( p, 'choppiness', 0, 1.6, 0.01 ).name( 'Choppiness λ' );
	wind.add( p, 'timeScale', 0, 3, 0.01 ).name( 'Time scale' );
	const cascades = wind.addFolder( 'Cascades' ).close();
	sim.cascades.forEach( ( c, i ) => {

		const o = { on: true };
		cascades.add( o, 'on' ).name( `${ c.L } m patch` ).onChange( ( v ) => { sampler.cascadeWeights[ i ].value = v ? 1 : 0; } );

	} );

	// --- water shading
	const look = gui.addFolder( 'Water' ).close();
	const colors = { absorption: '#000000', scatter: '#000000', sss: '#000000' };
	const toHex = ( c ) => '#' + c.getHexString( THREE.LinearSRGBColorSpace );
	const syncColors = () => { colors.scatter = '#' + water.scatterColor.value.clone().multiplyScalar( 4 ).getHexString(); colors.sss = '#' + water.sssColor.value.getHexString(); };
	syncColors();
	look.add( water.absorption.value, 'r', 0, 2, 0.005 ).name( 'Absorption R (1/m)' );
	look.add( water.absorption.value, 'g', 0, 1, 0.005 ).name( 'Absorption G (1/m)' );
	look.add( water.absorption.value, 'b', 0, 1, 0.005 ).name( 'Absorption B (1/m)' );
	look.addColor( colors, 'scatter' ).name( 'Scatter colour' ).onChange( ( v ) => water.scatterColor.value.set( v ).multiplyScalar( 0.25 ) );
	look.addColor( colors, 'sss' ).name( 'Subsurface colour' ).onChange( ( v ) => water.sssColor.value.set( v ) );
	look.add( water.sssStrength, 'value', 0, 4, 0.01 ).name( 'Subsurface strength' );
	look.add( water.roughness, 'value', 0.01, 0.3, 0.001 ).name( 'Roughness' );
	look.add( water.refractionStrength, 'value', 0, 0.2, 0.001 ).name( 'Refraction' );
	look.add( water.specularStrength, 'value', 0, 3, 0.01 ).name( 'Sun glints' );
	look.add( state, 'planar' ).name( 'Planar reflections' ).onChange( ( v ) => state.setPlanar( v ) );
	look.add( water.planarStrength, 'value', 0, 1, 0.01 ).name( 'Planar strength' );
	
	look.add( sampler.shallowDamping, 'value', 0, 1, 0.01 ).name( 'Shallow damping' );

	// --- foam
	const foam = gui.addFolder( 'Foam' ).close();
	foam.add( p, 'foamThreshold', 0, 1.2, 0.01 ).name( 'Jacobian threshold' );
	foam.add( p, 'foamGain', 0, 5, 0.01 ).name( 'Gain' );
	foam.add( p, 'foamDecay', 0, 0.98, 0.01 ).name( 'Kept per second' );
	foam.add( water.foamStrength, 'value', 0, 2, 0.01 ).name( 'Whitecaps' );
	foam.add( water.shoreFoam, 'value', 0, 2, 0.01 ).name( 'Shoreline foam' );
	foam.add( water.shoreWidth, 'value', 0.2, 8, 0.1 ).name( 'Shoreline width (m)' );
	foam.add( water.contactFoam, 'value', 0, 1.5, 0.01 ).name( 'Contact foam (m)' );

	// --- time. Weather, clouds and air have their own panel (sky/ui.js)
	const day = gui.addFolder( 'Time of day' );
	let skyTimer = null;
	day.add( state, 'time', 0, 24, 0.05 ).name( 'Time (h)' ).onChange( ( v ) => { clearTimeout( skyTimer ); skyTimer = setTimeout( () => state.setTime( v ), 15 ); } ).listen();
	day.add( state, 'dayMinutes', 0, 30, 0.5 ).name( 'Day length (min, 0 = stop)' );
	day.add( state, 'sunSide', 0, 360, 1 ).name( 'Sun side (°)' ).onChange( () => state.setTime( state.time ) ).listen();

	// --- scene and post
	const scn = gui.addFolder( 'Scene' ).close();
	scn.add( terrain.uniforms.caustics, 'value', 0, 3, 0.01 ).name( 'Caustics' );
	scn.add( underwater.uniforms.enabled, 'value', 0, 1, 1 ).name( 'Underwater fog' );
	scn.add( underwater.uniforms.density, 'value', 0, 0.2, 0.001 ).name( 'Underwater scattering' );
	scn.add( state, 'exposure', 0.1, 1.2, 0.01 ).name( 'Exposure' ).onChange( () => state.applySun() );
	scn.add( state.post, 'bloom' ).name( 'Bloom' ).onChange( ( v ) => state.setBloom( v ) );
	scn.add( glow.strength, 'value', 0, 1.5, 0.01 ).name( 'Bloom strength' );
	scn.add( { reset: () => floaters.reset() }, 'reset' ).name( 'Reset floating objects' );

	// --- views and debug
	const boatUI = gui.addFolder( 'Boat' );
	const driveCtl = boatUI.add( state, 'toggleDriving' ).name( 'Drive the boat  (B)' );
	boatUI.add( state, 'resetBoat' ).name( 'Reset boat' );
	boatUI.add( state.boat.sound, 'volume', 0, 1, 0.01 ).name( 'Volume' );
	boatUI.add( state.boat.sound, 'muted' ).name( 'Mute' );

	const view = gui.addFolder( 'View' );
	view.add( state, 'resetCamera' ).name( 'Start view' );
	view.add( state, 'waterlineView' ).name( 'At the waterline' );
	view.add( state, 'underwaterView' ).name( 'Underwater' );
	view.add( state, 'beachView' ).name( 'Beach' );
	view.add( state, 'valleyView' ).name( 'Valley' );
	view.add( state, 'riverView' ).name( 'River' );
	view.add( state, 'trailView' ).name( 'Trailhead' );
	view.add( state, 'bridgeView' ).name( 'River crossing' );
	view.add( state, 'summitView' ).name( 'Summit' );
	view.add( state, 'aerialView' ).name( 'Aerial' );
	view.add( water.debugView, 'value', { Shaded: 0, Normals: 1, Foam: 2, Height: 3, Transmittance: 4, Fresnel: 5 } ).name( 'Debug water' );

	applyPreset( 'Breeze' ); state.linkSea = true;

	return {
		get Hs() { return out.Hs; },
		setFps( fps, depth, speed = null ) { out.fps = fps; out.depth = depth; out.speed = speed; drawHud(); },
		applyPreset, refreshStats,
		gui,
	};

}
