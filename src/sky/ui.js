// Sky and weather controls (lil-gui).

import { WEATHER } from './weather.js';

export function createSkyGUI( gui, sky, { onWeather = () => {} } = {} ) {

	const w = sky.weather, s = sky.settings, a = { mode: sky.clouds.volumetric ? 'volumetric' : 'flat' };
	const f = gui.addFolder( 'Weather' );
	const proxy = { get preset() { return w.preset; }, set preset( v ) { w.set( v ); onWeather(); }, get storm() { return w.storm; }, set storm( v ) { w.setStorm( v ); onWeather(); } };
	f.add( proxy, 'preset', Object.keys( WEATHER ) ).name( 'Weather' ).listen();
	f.add( proxy, 'storm', 0, 1, 0.01 ).name( 'Storm (clear → thunder)' ).listen();
	f.add( w, 'auto' ).name( 'Changes by itself' );
	f.add( { now() { w.settle(); sky.cut(); } }, 'now' ).name( 'Skip to the end of the change' );
	const d = f.addFolder( 'Details' ).close();
	d.add( w, 'change', 1, 60, 1 ).name( 'Time to change (s)' );
	d.add( w, 'speed', 0.2, 10, 0.1 ).name( 'Ground wets and dries ×' );
	for ( const [ k, n ] of [ [ 'wetness', 'Wet ground' ], [ 'puddles', 'Puddles' ], [ 'flood', 'River level' ], [ 'snow', 'Lying snow' ] ] ) d.add( w.ground[ k ], 'value', 0, 1, 0.01 ).name( n ).listen();
	d.add( s, 'precipitation' ).name( 'Falling rain & snow' );
	d.add( sky.lightning, 'enabled' ).name( 'Lightning' );
	d.add( sky.lightning, 'strength', 0, 1, 0.05 ).name( 'Flash brightness' );

	const c = gui.addFolder( 'Clouds & air' ).close();
	c.add( a, 'mode', { 'Flat (fastest)': 'flat', 'Volumetric': 'volumetric', 'Volumetric, fine': 'fine' } ).name( 'Cloud quality' ).onChange( ( v ) => sky.setClouds( v ) );
	c.add( s, 'coverage', - 1, 1, 0.01 ).name( 'Cover ±' );
	c.add( s, 'density', 0, 2, 0.01 ).name( 'Cloud density ×' );
	c.add( sky.clouds.u.shadowStrength, 'value', 0, 1, 0.01 ).name( 'Cloud shadows' );
	c.add( s, 'wind', 0, 3, 0.05 ).name( 'Wind ×' );
	c.add( s, 'haze', 0, 0.0002, 0.000001 ).name( 'Haze' );
	c.add( sky.haze.uniforms.height, 'value', 80, 4000, 10 ).name( 'Haze height (m)' );
	c.add( s, 'mist', 0, 4, 0.05 ).name( 'Mist ×' );
	c.add( s, 'shafts', 0, 4, 0.05 ).name( 'Sun shafts' );
	c.add( s, 'turbidity', 0.5, 10, 0.1 ).name( 'Dust in the air' );
	c.add( s, 'rayleigh', 0.2, 3, 0.05 ).name( 'Blue of the air' );
	return f;

}
