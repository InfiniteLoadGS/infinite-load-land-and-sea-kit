// Terrain controls. Shape and erosion sliders rebuild the land when released; biome, colour and shading sliders are live.

import { TERRAIN_PRESETS } from './presets.js';
import { applyBiome } from './material.js';
import { createDebrisGUI } from '../debris/ui.js';

export function createTerrainGUI( gui, state ) {

	const { terrain, current, vegetation } = state, u = terrain.uniforms;
	const f = gui.addFolder( 'Terrain' );
	const pick = { preset: current.label, seed: current.shape.seed };
	const refresh = () => f.controllersRecursive().forEach( ( c ) => c.updateDisplay() );
	const rebuild = ( reset = false ) => state.regenerate( reset );

	f.add( pick, 'preset', Object.keys( TERRAIN_PRESETS ) ).name( 'Landscape' ).onChange( ( name ) => {

		const p = structuredClone( TERRAIN_PRESETS[ name ] );
		current.label = p.label; current.sunSide = p.sunSide; current.haze = p.haze;
		for ( const k of [ 'shape', 'erosion', 'biome', 'palette', 'sky' ] ) Object.assign( current[ k ], p[ k ] );
		refresh();
		rebuild( true );

	} );
	f.add( current.shape, 'seed', 0, 999, 1 ).name( 'Seed' ).onFinishChange( () => rebuild( true ) );
	f.add( { random() { current.shape.seed = Math.floor( Math.random() * 1000 ); refresh(); rebuild( true ); } }, 'random' ).name( 'New random land' );

	const s = f.addFolder( 'Shape (rebuilds)' ).close(), S = current.shape;
	const shape = ( k, a, b, st, n ) => s.add( S, k, a, b, st ).name( n ).onFinishChange( () => rebuild() );
	shape( 'mountainHeight', 0, 3500, 10, 'Mountain height (m)' );
	shape( 'mountainScale', 800, 9000, 50, 'Mountain spacing (m)' );
	shape( 'ridgeSharpness', 0.5, 4, 0.05, 'Ridge sharpness' );
	shape( 'mountainCover', 0, 1.2, 0.01, 'Mountain cover' );
	shape( 'hillHeight', 0, 300, 1, 'Hill height (m)' );
	shape( 'hillScale', 200, 4000, 10, 'Hill spacing (m)' );
	shape( 'continentScale', 1200, 14000, 50, 'Land mass size (m)' );
	shape( 'seaBias', - 0.6, 0.6, 0.01, 'Land ↔ sea' );
	shape( 'coastSlope', 0.01, 0.25, 0.005, 'Shore steepness' );
	shape( 'cliffs', 0, 120, 1, 'Sea cliffs (m)' );
	shape( 'octaves', 1, 11, 1, 'Octaves' );
	shape( 'lacunarity', 1.6, 2.8, 0.01, 'Lacunarity' );
	shape( 'persistence', 0.2, 0.7, 0.01, 'Persistence (roughness)' );
	shape( 'terraces', 0, 1, 0.01, 'Mesas' );
	shape( 'terraceStep', 20, 200, 1, 'Mesa step (m)' );
	shape( 'gullies', 0, 2, 0.01, 'Gullies' );
	shape( 'roughness', 0, 2.5, 0.01, 'Rock detail' );
	shape( 'streams', 0, 1, 0.05, 'Water in the rivers' );
	shape( 'warp', 0, 2, 0.01, 'Warp' );

	const e = f.addFolder( 'Erosion (rebuilds)' ).close(), E = current.erosion;
	const er = ( k, a, b, st, n ) => e.add( E, k, a, b, st ).name( n ).onFinishChange( () => rebuild() );
	er( 'intensity', 0, 3, 0.05, 'River erosion' );
	er( 'thermal', 0, 1.2, 0.05, 'Rockfall' );
	er( 'talus', 15, 65, 1, 'Slope angle of loose rock (°)' );
	er( 'deposition', 0, 1.5, 0.05, 'Deposits' );
	er( 'iterations', 0, 3, 0.1, 'Duration' );

	const b = f.addFolder( 'Biome' ).close(), B = current.biome;
	const live = () => { applyBiome( u, current ); vegetation.touch?.(); };
	const bio = ( k, a, z, st, n ) => b.add( B, k, a, z, st ).name( n ).onChange( live );
	bio( 'snowLine', - 200, 3000, 10, 'Snow line (m)' );
	bio( 'snowAmount', 0, 1, 0.01, 'Snow' );
	bio( 'treeLine', 0, 2000, 10, 'Tree line (m)' );
	bio( 'trees', 0, 1, 0.01, 'Forest' );
	bio( 'broadleaf', 0, 1, 0.01, 'Conifer ↔ broadleaf' );
	bio( 'grass', 0, 1, 0.01, 'Grass' );
	bio( 'moisture', 0, 1, 0.01, 'Moisture' );
	bio( 'beach', 0, 15, 0.1, 'Beach height (m)' );
	bio( 'rockSlope', 0.2, 1.5, 0.01, 'Bare rock slope' );
	bio( 'desert', 0, 1, 0.01, 'Desert' );
	bio( 'strata', 0, 1, 0.01, 'Rock strata' );
	bio( 'wetness', 0, 1, 0.01, 'Rain wetness' );

	const m = f.addFolder( 'Surface' ).close();
	const P = current.palette;
	for ( const k of [ 'grass', 'grassDry', 'forest', 'soil', 'rock', 'strata', 'scree', 'sand', 'pebbles', 'snow' ] ) m.addColor( P, k ).name( { grassDry: 'dry grass' }[ k ] || k ).onChange( live );
	m.add( u.textureScale, 'value', 0.3, 4, 0.05 ).name( 'Texture scale' );
	m.add( u.textureStrength, 'value', 0, 1, 0.01 ).name( 'Texture strength' );
	m.add( u.normalStrength, 'value', 0, 2.5, 0.01 ).name( 'Detail normals' );
	m.add( u.macro, 'value', 0, 2, 0.01 ).name( 'Macro variation' );
	m.add( u.aoStrength, 'value', 0, 1, 0.01 ).name( 'Ambient occlusion' );
	m.add( u.shadowStrength, 'value', 0, 1, 0.01 ).name( 'Terrain shadows' );

	const d = f.addFolder( 'Mesh & debug' ).close();
	d.add( terrain.lod.u.detail, 'value', 40, terrain.lod.maxDetail, 1 ).name( 'Triangle density' );
	if ( terrain.mesh ) d.add( terrain.mesh.material, 'wireframe' ).name( 'Wireframe' );
	d.add( u.debugView, 'value', { Shaded: 0, Normals: 1, Slope: 2, Curvature: 3, 'Sun & sky light': 4, 'Rivers & erosion': 5, 'Detail levels': 6, 'Material weights': 7, Forest: 8 } ).name( 'Debug land' );
	if ( vegetation.gui ) vegetation.gui( f );
	if ( state.debris ) createDebrisGUI( f, state );

	if ( terrain.rivers ) {

		const w = f.addFolder( 'Rivers' ).close(), r = terrain.rivers.uniforms;
		w.add( terrain.rivers, 'visible' ).name( 'Show water' );
		w.add( r.speed, 'value', 0, 2.5, 0.05 ).name( 'Current' );
		w.add( r.ripples, 'value', 0, 2, 0.05 ).name( 'Ripples' );
		w.add( r.foam, 'value', 0, 1.5, 0.05 ).name( 'White water' );
		w.add( r.clarity, 'value', 0.2, 4, 0.05 ).name( 'Clarity' );

	}

	const v = f.add( state, 'mode', { Orbit: 'orbit', 'Fly  (F)': 'fly', 'Walk  (G)': 'walk' } ).name( 'Camera' ).onChange( ( x ) => state.setMode( x ) ).listen();
	void v;
	// land first, then the sea controls
	gui.$children.prepend( f.domElement );
	return f;

}
