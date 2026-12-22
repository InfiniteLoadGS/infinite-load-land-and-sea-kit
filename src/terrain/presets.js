// Terrain presets. Everything here is plain data: heights and lengths are metres, colours are sRGB hex.
//
//  shape    how the land is built (see height.js)
//  erosion  the simulated part (see erosion.js)
//  biome    where each material goes (see material.js) and what grows there (see vegetation.js)
//  palette  average colour of each material layer; the photo textures only add variation around it
//  sky      time of day and air that suit the place

const shape = {
	seed: 7,
	continentScale: 6500, // size of land masses
	seaBias: 0.05, // more = more land
	coastSlope: 0.05, // how fast land rises from the shore
	landRise: 70, // height of the coastal plain
	seaDepth: 95, // depth of the open sea
	cliffs: 0, // height of sea cliffs, in patches
	hillHeight: 60, hillScale: 1300,
	mountainHeight: 900, mountainScale: 4200, ridgeSharpness: 1.6, mountainCover: 0.55,
	octaves: 9, lacunarity: 2.05, persistence: 0.47,
	warp: 1,
	terraces: 0, terraceStep: 70,
	gullies: 1,
	roughness: 1, // small-scale rock detail
	streams: 1, // water in the river beds, 0 = dry
	peaks: 0, // volcanic cones / sea stacks for islands
};
const erosion = { intensity: 1, thermal: 1, talus: 38, deposition: 0.6, iterations: 1 };
const biome = {
	beach: 2.3, // height sand reaches above the sea
	snowLine: 750, snowAmount: 1, treeLine: 560, trees: 0.6, grass: 1, moisture: 0.55,
	rockSlope: 0.72, // slope (rise/run) where bare rock takes over
	desert: 0, wetness: 0, strata: 0, broadleaf: 0, rocks: 0.6,
};
const palette = { sand: '#cdb68a', grass: '#66752f', soil: '#6d5a41', rock: '#837d75', strata: '#8d8478', scree: '#8f877b', snow: '#eef3fa', pebbles: '#8b8680', forest: '#24341a', grassDry: '#94894c' };
const sky = { elevation: 24, azimuth: 200, turbidity: 2, rayleigh: 1.5, clouds: 0.3 };

const make = ( label, o ) => ( {
	label,
	shape: { ...shape, ...o.shape }, erosion: { ...erosion, ...o.erosion }, biome: { ...biome, ...o.biome },
	palette: { ...palette, ...o.palette }, sky: { ...sky, ...o.sky }, sunSide: o.sunSide ?? 105, haze: o.haze ?? 1,
} );

export const TERRAIN_PRESETS = {
	Coastal: make( 'Coastal', {
		shape: { seed: 11, continentScale: 5200, seaBias: 0.08, cliffs: 42, hillHeight: 95, hillScale: 1100, mountainHeight: 620, mountainScale: 3600, mountainCover: 0.5 },
		erosion: { talus: 31 },
		biome: { snowLine: 1500, treeLine: 560, trees: 0.8, moisture: 0.66, broadleaf: 0.35, rockSlope: 0.86 },
	} ),
	Alpine: make( 'Alpine', {
		shape: { seed: 3, continentScale: 7000, seaBias: 0.1, coastSlope: 0.09, landRise: 110, mountainHeight: 1650, mountainScale: 6400, ridgeSharpness: 1.45, mountainCover: 0.85, hillHeight: 80 },
		erosion: { intensity: 1.15, talus: 31 },
		biome: { snowLine: 330, treeLine: 340, trees: 0.8, moisture: 0.6, beach: 2 },
		palette: { rock: '#7b7c80', scree: '#86858a', strata: '#77787c', grass: '#55662c' }, sky: { elevation: 21, clouds: 0.35, rayleigh: 1.7 },
	} ),
	Desert: make( 'Desert', {
		shape: { seed: 21, continentScale: 6000, seaBias: 0.14, coastSlope: 0.035, landRise: 60, hillHeight: 45, mountainHeight: 620, mountainScale: 3300, ridgeSharpness: 1.0, mountainCover: 0.7, terraces: 0.85, terraceStep: 78, roughness: 0.8, streams: 0 },
		erosion: { intensity: 0.75, thermal: 0.5, talus: 48, deposition: 0.9 },
		biome: { beach: 4, snowLine: 9000, treeLine: 600, trees: 0.05, grass: 0.12, moisture: 0.12, desert: 1, strata: 1, rockSlope: 0.62, rocks: 0.8, broadleaf: 1 },
		palette: { sand: '#dba56a', grass: '#8b8247', soil: '#b07a4e', rock: '#a5674a', strata: '#ab6a47', scree: '#b5825a', pebbles: '#a08a76', forest: '#6b6236', grassDry: '#a98f58' },
		sky: { elevation: 27, clouds: 0.12, turbidity: 3, rayleigh: 1.1 },
	} ),
	Islands: make( 'Islands', {
		shape: { seed: 14, continentScale: 2700, seaBias: - 0.2, coastSlope: 0.055, landRise: 45, seaDepth: 70, hillHeight: 55, hillScale: 800, mountainHeight: 460, mountainScale: 2100, mountainCover: 0.75, ridgeSharpness: 1.35, warp: 0.8 },
		erosion: { intensity: 1.1, talus: 34 },
		biome: { beach: 2.8, snowLine: 9000, treeLine: 420, trees: 0.8, moisture: 0.85, broadleaf: 1, rockSlope: 0.85 },
		palette: { sand: '#d9c79c', grass: '#5f7d2c', rock: '#6f665b', forest: '#263b1c', scree: '#7d7264', grassDry: '#8b8f45' },
		sky: { elevation: 38, clouds: 0.3, rayleigh: 1.2 },
	} ),
	'Rolling Hills': make( 'Rolling Hills', {
		shape: { seed: 5, continentScale: 7500, seaBias: 0.12, coastSlope: 0.045, landRise: 55, cliffs: 22, hillHeight: 130, hillScale: 1500, mountainHeight: 130, mountainScale: 3800, mountainCover: 0.4, persistence: 0.36, gullies: 0.45, roughness: 0.4 },
		erosion: { intensity: 0.45, thermal: 1, talus: 28, deposition: 0.9 },
		biome: { snowLine: 9000, treeLine: 900, trees: 0.35, moisture: 0.6, broadleaf: 0.85, rocks: 0.3 },
		palette: { grass: '#6d8534', grassDry: '#9c9550' }, sky: { elevation: 30, clouds: 0.45 },
	} ),
	Mountains: make( 'Mountains', {
		erosion: { talus: 35 },
		shape: { seed: 9, continentScale: 6500, seaBias: 0.08, coastSlope: 0.08, landRise: 90, mountainHeight: 1300, mountainScale: 5000, ridgeSharpness: 1.55, mountainCover: 0.8, hillHeight: 90 },
		biome: { snowLine: 560, treeLine: 470, trees: 0.7, moisture: 0.55 },
		sky: { elevation: 15, azimuth: 200, clouds: 0.4, turbidity: 3, rayleigh: 1.9 },
	} ),
};
