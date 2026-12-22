// Boat sound: a low engine, water rushing past the hull, and a soft thump-and-wash when the bow lands.
// Everything goes through one volume control and a limiter, and nothing uses raw white noise.

export class BoatSound {

	constructor() {

		this.ctx = null;
		this.volume = 0.5; // 0..1
		this.muted = false;
		this.lastSlam = - 10;

	}

	// browsers only allow sound after a key press or tap
	start() {

		if ( this.ctx || this.failed ) return;
		try { this.build( new AudioContext() ); } catch ( e ) { this.ctx = null; this.failed = true; }

	}

	build( ctx ) {

		this.ctx = ctx;
		this.master = ctx.createGain();
		this.master.gain.value = 0;
		const limiter = ctx.createDynamicsCompressor();
		limiter.threshold.value = - 18; limiter.ratio.value = 6; limiter.attack.value = 0.005; limiter.release.value = 0.2;
		this.master.connect( limiter ).connect( ctx.destination );

		// four seconds of pink noise (Paul Kellet's filter): even energy per octave, like real water. Ends blended so it loops.
		const n = ctx.sampleRate * 4, tail = Math.floor( ctx.sampleRate * 0.25 ), raw = new Float32Array( n + tail );
		let b0 = 0, b1 = 0, b2 = 0;
		for ( let i = 0; i < raw.length; i ++ ) {

			const w = Math.random() * 2 - 1;
			b0 = 0.99765 * b0 + w * 0.099046; b1 = 0.963 * b1 + w * 0.2965164; b2 = 0.57 * b2 + w * 1.0526913;
			raw[ i ] = ( b0 + b1 + b2 + w * 0.1848 ) * 0.18;

		}
		this.pink = ctx.createBuffer( 1, n, ctx.sampleRate );
		const d = this.pink.getChannelData( 0 );
		for ( let i = 0; i < n; i ++ ) { const k = Math.min( 1, i / tail ); d[ i ] = raw[ i ] * Math.sqrt( k ) + ( i < tail ? raw[ n + i ] * Math.sqrt( 1 - k ) : 0 ); }

		const filter = ( type, f, q = 0.7 ) => { const x = ctx.createBiquadFilter(); x.type = type; x.frequency.value = f; x.Q.value = q; return x; };
		const gain = ( v ) => { const x = ctx.createGain(); x.gain.value = v; return x; };
		this.filter = filter; this.gain = gain;

		// engine: a few soft harmonics of the firing rate through a low filter, instead of a raw buzz
		const wave = ctx.createPeriodicWave( new Float32Array( 8 ), new Float32Array( [ 0, 1, 0.62, 0.4, 0.2, 0.12, 0.06, 0.03 ] ) );
		this.osc = ctx.createOscillator(); this.osc.setPeriodicWave( wave );
		this.sub = ctx.createOscillator(); this.sub.setPeriodicWave( wave ); this.sub.detune.value = 9;
		this.engineTone = filter( 'lowpass', 260 );
		this.engineGain = gain( 0 );
		this.osc.connect( this.engineTone ); this.sub.connect( this.engineTone );
		this.engineTone.connect( this.engineGain ).connect( this.master );
		this.osc.start(); this.sub.start();

		// water along the hull
		const rush = ctx.createBufferSource(); rush.buffer = this.pink; rush.loop = true;
		this.rushTone = filter( 'lowpass', 500 );
		this.rushGain = gain( 0 );
		rush.connect( filter( 'highpass', 140 ) ).connect( this.rushTone ).connect( this.rushGain ).connect( this.master );
		rush.start();

	}

	// the bow landing: a low thump, then a wash that swells and dies away. strength 0..1
	slam( strength ) {

		const ctx = this.ctx;
		if ( ! ctx || this.muted ) return;
		const t = ctx.currentTime;
		if ( t - this.lastSlam < 0.6 ) return;
		this.lastSlam = t;
		const vary = 0.9 + Math.random() * 0.2;

		const o = ctx.createOscillator(), og = this.gain( 0 );
		o.frequency.setValueAtTime( 105 * vary, t );
		o.frequency.exponentialRampToValueAtTime( 48, t + 0.16 );
		og.gain.setValueAtTime( 0, t );
		og.gain.linearRampToValueAtTime( 0.1 + 0.4 * strength, t + 0.012 );
		og.gain.exponentialRampToValueAtTime( 0.0005, t + 0.28 );
		o.connect( og ).connect( this.master );
		o.start( t ); o.stop( t + 0.3 );

		const len = 0.55 + 0.7 * strength;
		const w = ctx.createBufferSource(); w.buffer = this.pink;
		const tone = this.filter( 'lowpass', 700 ), wg = this.gain( 0 );
		tone.frequency.setValueAtTime( ( 650 + 900 * strength ) * vary, t );
		tone.frequency.exponentialRampToValueAtTime( 260, t + len );
		wg.gain.setValueAtTime( 0, t );
		wg.gain.linearRampToValueAtTime( 0.05 + 0.3 * strength, t + 0.05 );
		wg.gain.setTargetAtTime( 0, t + 0.08, len * 0.28 );
		w.connect( this.filter( 'highpass', 110 ) ).connect( tone ).connect( wg ).connect( this.master );
		w.start( t, Math.random() * 2, len + 0.6 );

	}

	update( { throttle, speed, propWet, driving } ) {

		if ( ! this.ctx ) return;
		const t = this.ctx.currentTime, th = Math.abs( throttle ), sp = Math.min( Math.abs( speed ) / 11, 1 );
		this.master.gain.setTargetAtTime( driving && ! this.muted ? this.volume : 0, t, 0.12 );
		// revs follow throttle and speed, and rise a little when the propeller leaves the water
		const rev = Math.min( 1, 0.12 + th * 0.5 + sp * 0.28 + ( 1 - propWet ) * th * 0.12 );
		const hz = 30 + rev * 62;
		this.osc.frequency.setTargetAtTime( hz, t, 0.18 );
		this.sub.frequency.setTargetAtTime( hz * 0.5, t, 0.18 );
		this.engineTone.frequency.setTargetAtTime( 150 + rev * 330, t, 0.15 );
		this.engineGain.gain.setTargetAtTime( 0.05 + th * 0.07, t, 0.2 );
		this.rushTone.frequency.setTargetAtTime( 320 + sp * 700, t, 0.3 );
		this.rushGain.gain.setTargetAtTime( sp * sp * 0.16 * ( 0.4 + 0.6 * propWet ), t, 0.25 );

	}

}
