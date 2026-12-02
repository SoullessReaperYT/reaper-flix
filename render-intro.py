"""Render Reaper Flix's eight-second scythe crest and title-card background."""

import argparse
from pathlib import Path
import subprocess
import wave

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H, FPS, DURATION = 1280, 720, 24, 8
M = 500
RNG = np.random.default_rng(417)


def smooth(a, b, t):
    x = np.clip((t - a) / (b - a), 0, 1)
    return x * x * (3 - 2 * x)


def curve(points):
    a, b, c, d = np.array(points, dtype=float)
    return [tuple(p) for u in np.linspace(0, 1, 42)
            for p in [(1-u)**3*a + 3*(1-u)**2*u*b + 3*(1-u)*u*u*c + u**3*d]]


def shape(points):
    return [(round((x + 200) * M / 400), round((y + 200) * M / 400)) for x, y in points]


blade = (
    curve([(-154, -35), (-71, -162), (71, -177), (145, -90)])
    + curve([(145, -90), (83, -113), (-15, -109), (-67, -66)])
    + curve([(-67, -66), (-111, -38), (-130, -32), (-154, -35)])
)
shaft = [(67, -119), (84, -113), (-27, 130), (-47, 149), (-47, 119), (67, -119)]
facet = (
    curve([(-146, -39), (-61, -150), (69, -163), (139, -91)])
    + curve([(139, -91), (47, -132), (-59, -118), (-146, -39)])
)
mark = Image.new('L', (M, M))
mark_draw = ImageDraw.Draw(mark)
mark_draw.polygon(shape(blade), fill=255)
mark_draw.polygon(shape(shaft), fill=255)
facets = Image.new('L', (M, M))
facet_draw = ImageDraw.Draw(facets)
facet_draw.polygon(shape(facet), fill=255)
facet_draw.polygon(shape([(68, -114), (75, -111), (-43, 140), (-42, 119)]), fill=180)
rim = (np.asarray(mark, dtype=np.float32) -
       np.asarray(mark.filter(ImageFilter.MinFilter(5)), dtype=np.float32)) / 255
mask = np.asarray(mark, dtype=np.float32) / 255
facet_mask = np.asarray(facets, dtype=np.float32) / 255
sy, sx = np.mgrid[-1:1:complex(M), -1:1:complex(M)].astype(np.float32)
metal = 0.76 + 0.12*np.sin(sx*5 + sy*3) + 0.035*np.sin(sy*195+sx*60)
lighting_axis = sx - 0.44*sy

yy, xx = np.mgrid[-1:1:complex(H), -1:1:complex(W)].astype(np.float32)
dark = np.exp(-1.9*(xx*xx + 1.3*yy*yy))
flare = np.exp(-((xx+0.36)**2*2.4 + (yy-0.22)**2*8.0))
edge = np.exp(-((xx-0.47+yy*0.4)**2*7 + (yy+0.39)**2*12))
grain = RNG.normal(0, 0.85, (H, W)).astype(np.float32)
stars = [(RNG.uniform(-.85, .85), RNG.uniform(-.67, .8), RNG.random(),
          RNG.uniform(0, 6.3)) for _ in range(55)]


def lettering(value, size, spacing, color):
    font = ImageFont.truetype('C:/Windows/Fonts/segoeui.ttf', size)
    widths = [font.getlength(c) for c in value]
    layer = Image.new('RGBA', (int(sum(widths) + spacing*(len(value)-1)) + 8, size + 20))
    draw = ImageDraw.Draw(layer)
    x = 4
    for char, char_width in zip(value, widths):
        draw.text((round(x), 3), char, font=font, fill=color)
        x += char_width + spacing
    return layer.crop(layer.getbbox())


wordmark = lettering('REAPER FLIX', 32, 8.0, (244, 218, 210, 255))
credit = lettering('Brought to you by Reaper Flix', 21, 1.8, (230, 200, 193, 255))


def put(canvas, layer, xy, opacity):
    if opacity <= .001:
        return
    frame = layer.copy()
    if opacity < .999:
        frame.putalpha(frame.getchannel('A').point(lambda p: round(p * opacity)))
    canvas.alpha_composite(frame, (round(xy[0] - layer.width/2), round(xy[1] - layer.height/2)))


def crest(t, size, center_y, opacity, canvas):
    if opacity <= .001:
        return
    travel = -1.4 + 2.9*smooth(.42, 1.39, t)
    reveal = np.clip((travel-lighting_axis)/.27, 0, 1)
    sweep = np.exp(-((lighting_axis - (-1.45 + 2.9*smooth(.75, 2.52, t)))**2)/.052)
    late_shine = .45 * np.exp(-((lighting_axis - (-1.6 + 3.2*smooth(4.2, 5.9, t)))**2)/.12)
    glow = np.minimum(1, sweep + late_shine)
    rgba = np.empty((M, M, 4), dtype=np.uint8)
    for channel, (base, hue, shine, bevel) in enumerate([(153, 71, 113, 60), (72, 72, 135, 67), (66, 67, 129, 57)]):
        rgba[:, :, channel] = np.clip(metal*base + facet_mask*hue + glow*shine + rim*bevel, 0, 255)
    rgba[:, :, 3] = np.rint(mask * reveal * 255).astype(np.uint8)
    glyph = Image.fromarray(rgba).resize((size, size), Image.Resampling.LANCZOS)
    halo = Image.new('RGBA', glyph.size, (221, 43, 44, 0))
    halo.putalpha(glyph.getchannel('A').filter(ImageFilter.GaussianBlur(max(2, size*.032))).point(lambda p: p*.26))
    put(canvas, halo, (W/2, center_y), opacity)
    put(canvas, glyph, (W/2, center_y), opacity)


def frame(n):
    t = n/FPS
    fade = smooth(.0, .58, t)*(1-smooth(7.43, 7.98, t))
    pulse = .36 + .42*np.exp(-((t-1.34)/.63)**2) + .24*np.exp(-((t-3.73)/.81)**2)
    red = (2 + 9*dark + 21*flare*pulse + 13*edge*pulse + grain) * fade
    rgb = np.stack((red, red*.30+1*fade, red*.36+1*fade), axis=-1).clip(0, 255).astype(np.uint8)
    canvas = Image.fromarray(rgb).convert('RGBA')
    deco = Image.new('RGBA', (W, H))
    draw = ImageDraw.Draw(deco)
    for x, y, strength, phase in stars:
        cx, cy = (x+1)*W/2 + 12*t, (y+1)*H/2 - 5*t
        opacity = int(fade*(.24+.76*(.5+.5*np.sin(phase+t*1.9)))*(15+70*strength))
        if opacity > 4:
            draw.ellipse((cx, cy, cx+max(1, 1.9*strength), cy+max(1, 1.9*strength)), fill=(182, 68, 62, opacity))
    move = smooth(2.85, 3.81, t)
    center_y = H*(.43 - .135*move)
    size = round(442 - 271*move + 19*(1-smooth(.6, 2.0, t)))
    ring = size * .447
    if t > .49:
        arc = int(113*smooth(.49, 1.65, t))
        alpha = int(169*fade*(1-.43*move))
        bounds = (W/2-ring, center_y-ring, W/2+ring, center_y+ring)
        draw.arc(bounds, 197, 197+arc, fill=(139, 59, 57, alpha), width=1)
        draw.arc(bounds, 21, 21+arc, fill=(200, 96, 81, alpha), width=1)
        for angle in (20, 151, 196, 329):
            theta = np.deg2rad(angle)
            x = W/2 + ring*np.cos(theta)
            y = center_y + ring*np.sin(theta)
            a = int(alpha*.83*smooth(1, 2, t))
            draw.rectangle((x-1, y-1, x+1, y+1), fill=(237, 135, 112, a))
    credit_fade = smooth(3.98, 4.48, t)*(1-smooth(7.35, 7.98, t))
    line_y = H*.630
    alpha = int(credit_fade*156)
    draw.line((W/2-40, line_y, W/2-8, line_y), fill=(188, 88, 82, alpha), width=1)
    draw.line((W/2+8, line_y, W/2+40, line_y), fill=(188, 88, 82, alpha), width=1)
    draw.polygon([(W/2, line_y-3), (W/2+3, line_y), (W/2, line_y+3), (W/2-3, line_y)],
                 fill=(222, 131, 112, alpha))
    canvas.alpha_composite(deco)
    crest(t, size, center_y, fade, canvas)
    put(canvas, wordmark, (W/2, H*.746), smooth(1.17, 1.83, t)*(1-smooth(2.72, 3.18, t)))
    put(canvas, credit, (W/2, H*.685), credit_fade)
    return canvas.convert('RGB')


def sound(path):
    rate = 48000
    t = np.arange(DURATION*rate)/rate
    rng = np.random.default_rng(740)
    noise = rng.standard_normal(len(t))
    texture = np.convolve(noise, np.ones(38)/38, mode='same')
    breath = smooth(.05, .88, t)*(1-smooth(1.26, 2.55, t))
    left, right = [], []
    for channel, phase in enumerate([0., .68]):
        hum = (np.sin(2*np.pi*43*t)+.34*np.sin(2*np.pi*65*t+phase))*.063*breath
        rush = texture*.18*np.exp(-((t-.94)/.49)**2)
        hit = np.maximum(0, t-1.15)
        bass = np.sin(2*np.pi*(45*hit+4*(1-np.exp(-hit*11))))*.24*np.exp(-hit*2.4)*smooth(0, .037, hit)
        bloom = np.maximum(0, t-3.62)
        strings = sum(np.sin(2*np.pi*(f*bloom)+phase)*a for f, a in [(110, .037), (164.81, .026), (261.63, .017), (329.63, .010)])
        strings *= smooth(0, .59, bloom)*np.exp(-bloom*.63)
        tail = smooth(0, .24, t)*(1-smooth(7.03, 7.93, t))
        samples = (hum + rush + bass + strings + .011*texture*np.sin(2*np.pi*170*t+phase))*tail
        (left if channel == 0 else right).extend(samples)
    stereo = np.stack((left, right), -1)
    with wave.open(str(path), 'wb') as f:
        f.setparams((2, 2, rate, 0, 'NONE', 'not compressed'))
        f.writeframes(np.rint(np.clip(stereo, -1, 1)*32767).astype('<i2').tobytes())


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--ffmpeg', required=True)
    p.add_argument('--output', required=True, type=Path)
    p.add_argument('--voice', type=Path)
    args = p.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    picture = args.output.with_name('intro-picture.mp4')
    score = args.output.with_name('intro-score.wav')
    sound(score)
    with subprocess.Popen([args.ffmpeg, '-y', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo',
                           '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', 'pipe:0',
                           '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p',
                           '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
                           str(picture)], stdin=subprocess.PIPE) as render:
        for n in range(DURATION * FPS):
            render.stdin.write(frame(n).tobytes())
        render.stdin.close()
        if render.wait():
            raise SystemExit('Picture render failed.')
    command = [args.ffmpeg, '-y', '-hide_banner', '-loglevel', 'error', '-i', str(picture), '-i', str(score)]
    if args.voice:
        command += ['-i', str(args.voice), '-filter_complex',
                    '[2:a]silenceremove=start_periods=1:start_duration=0.018:start_threshold=-52dB,'
                    'asetrate=16680,aresample=48000,atempo=1.13,highpass=f=80,lowpass=f=4800,'
                    'aecho=0.74:0.72:103|189:0.17|0.08,pan=stereo|c0=0.8*c0|c1=0.8*c0,adelay=1430:all=1[v];'
                    '[1:a][v]amix=inputs=2:normalize=0,alimiter=limit=0.84:level=false,'
                    'afade=t=out:st=7.1:d=0.9[a]', '-map', '0:v:0', '-map', '[a]']
    else:
        command += ['-map', '0:v:0', '-map', '1:a:0']
    subprocess.run(command + ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
                              '-t', str(DURATION), str(args.output)], check=True)
    picture.unlink()
    score.unlink()


if __name__ == '__main__':
    main()
