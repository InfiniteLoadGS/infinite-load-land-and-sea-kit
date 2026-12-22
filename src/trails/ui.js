// Panel for paths. Width, wear, strip and mud are live. The rest changes the routes, so the ground is rebuilt when you let go.

import { STYLES } from './trails.js';

/** rebuild(): called when routes must be worked out again. */
export function createTrailsGUI( parent, trails, structures, rebuild ) {

	const f = parent.addFolder( 'Paths & trails' ).close(), s = trails.settings, u = trails.u, pick = { style: s.style ?? 'Match the land', info: '–' };
	f.add( pick, 'style', [ 'Match the land', ...Object.keys( STYLES ) ] ).name( 'Style' ).onChange( ( v ) => { s.style = v === 'Match the land' ? null : v; rebuild(); } );
	f.add( s, 'enabled' ).name( 'Paths' ).onChange( rebuild );
	f.add( s, 'count', 1, 8, 1 ).name( 'Places to reach' ).onFinishChange( rebuild );
	f.add( s, 'loops', 0, 3, 1 ).name( 'Round trips' ).onFinishChange( rebuild );
	f.add( s, 'zigzag', 0.3, 3, 0.05 ).name( 'Zigzag on slopes' ).onFinishChange( rebuild );
	f.add( s, 'props', 0, 2, 0.05 ).name( 'Signs, fences, markers' ).onFinishChange( rebuild );
	f.add( u.width, 'value', 0.6, 1.5, 0.01 ).name( 'Width ×' ).onFinishChange( rebuild );
	f.add( u.wear, 'value', 0, 1.3, 0.01 ).name( 'Wear' );
	f.add( u.strip, 'value', 0, 1.5, 0.01 ).name( 'Grass between wheels' );
	f.add( u.mud, 'value', 0, 1.6, 0.01 ).name( 'Mud in rain' );
	const c = f.add( pick, 'info' ).name( 'Network' ).disable();
	f.refreshInfo = () => { const km = trails.lines.reduce( ( a, L ) => a + L.length, 0 ) / 1000, t = structures.stats || {}; pick.info = trails.lines.length ? `${ km.toFixed( 1 ) } km, ${ trails.places.length } places, ${ t.bridges + t.stones || 0 } crossings` : 'none'; c.updateDisplay(); };
	f.refreshInfo();
	return f;

}
