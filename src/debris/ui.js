// Panel for rocks and debris. Everything is live.

import { LANDSCAPES, MATCH } from './rules.js';

export function createDebrisGUI( parent, state ) {

	const { debris, current } = state, U = debris.uniforms, f = parent.addFolder( 'Rocks & debris' ).close();
	const pick = { style: 'Match the land', count: '–' };
	const apply = () => debris.setLandscape( pick.style === 'Match the land' ? MATCH[ current.label ] || 'Coastal' : pick.style );
	state.matchDebris = apply;
	f.add( pick, 'style', [ 'Match the land', ...Object.keys( LANDSCAPES ) ] ).name( 'Style' ).onChange( apply );
	for ( const [ k, title ] of [ [ 'near', 'Pebbles, twigs, shells' ], [ 'medium', 'Stones & branches' ], [ 'large', 'Boulders & logs' ] ] ) {

		const L = debris.layers[ k ], g = f.addFolder( title ), t = { on: true }, again = () => debris.refresh();
		g.add( t, 'on' ).name( 'Show' ).onChange( ( v ) => { L.on.value = v ? 1 : 0; again(); } );
		g.add( L.density, 'value', 0, 3, 0.05 ).name( 'Density' ).onChange( again );
		g.add( L.size, 'value', 0.4, 2, 0.05 ).name( 'Size' ).onChange( again );
		g.add( L.range, 'value', L.maxRange * 0.2, L.maxRange, 1 ).name( 'Fade distance (m)' ).onChange( again );

	}
	f.add( U.cluster, 'value', 0, 1.6, 0.05 ).name( 'Clustering' ).onChange( () => debris.refresh() );
	f.add( U.slopeLimit, 'value', 0.3, 2, 0.02 ).name( 'Steepest slope' ).onChange( () => debris.refresh() );
	f.add( U.burial, 'value', 0, 2, 0.05 ).name( 'Sunk into ground' ).onChange( () => debris.refresh() );
	for ( const [ k, n ] of [ [ 'moss', 'Moss' ], [ 'lichen', 'Lichen' ], [ 'dust', 'Blown sand' ] ] ) f.add( U[ k ], 'value', 0, 1, 0.01 ).name( n ).listen();
	f.add( debris.colliders, 'enabled' ).name( 'Solid' );
	const c = f.add( pick, 'count' ).name( 'Drawn' ).disable();
	setInterval( async () => { if ( f._closed ) return; const n = await debris.count().catch( () => null ); if ( n ) { pick.count = `${ n.near } / ${ n.medium } / ${ n.large }`; c.updateDisplay(); } }, 1000 );
	return f;

}
