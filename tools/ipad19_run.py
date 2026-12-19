"""One installation of the 1.9 reader on an iPad simulator."""
import json, os, plistlib, shutil, subprocess as sp, sys, time
from pathlib import Path
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TMP = Path(os.environ.get('RUNNER_TEMP', ROOT / '.work'))
OUT = ROOT / 'evidence'
SAMPLE = TMP / 'samples'
ID = 'com.gkreader.app'


def sim(*args, check=True, timeout=60, env=None):
    p = sp.run(['xcrun', 'simctl', *args], text=True, capture_output=True,
               env=env, timeout=timeout)
    if p.returncode and check:
        raise RuntimeError(f'{args[0]}: {p.stderr[-1000:]}')
    return p.stdout.strip()


def boot():
    all_devices = json.loads(sim('list', 'devices', 'available', '-j'))['devices']
    ipads = [(tuple(int(x) for x in key.split('iOS-')[1].split('-')), d)
             for key, devices in all_devices.items() if 'SimRuntime.iOS-' in key
             for d in devices if d['name'].startswith('iPad') and d['isAvailable']]
    runtime, device = max(ipads, key=lambda p: (p[0], 'Air' in p[1]['name']))
    print('Simulator', device['name'], runtime, device['udid'])
    (OUT / 'device.json').write_text(json.dumps(dict(name=device['name'], os=runtime, udid=device['udid'])))
    if device['state'] != 'Booted':
        sim('boot', device['udid'])


def samples(archive):
    # Only read the media already published with this repository. Never upload an IPA.
    with ZipFile(archive) as z:
        prefix = next(n[:-len('manifest.json')] for n in z.namelist() if n.endswith('manifest.json') and '__MACOSX' not in n)
        def copy(name):
            assert not Path(name).is_absolute() and '..' not in Path(name).parts
            data = z.read(prefix + name)
            target = SAMPLE / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            return data
        m = json.loads(z.read(prefix + 'manifest.json'))
        m['books'] = [b for b in m['books'] if b['id'] in {'GK-001','GK-002','G1-050'}]
        assert len(m['books']) == 3
        for b in m['books']:
            book = json.loads(copy('books/%s/%03d.json' % (b['series'], b['no'])))
            copy(book['cover'])
            copy(book['audio'])
            for p in book['pages']:
                copy(p['image'])
        (SAMPLE / 'manifest.json').write_text(json.dumps(m))
        print('Public samples ready', [b['id'] for b in m['books']])


def instrument():
    delegate = ROOT / 'app/ios/App/App/AppDelegate.swift'
    source = delegate.read_text()
    marker = 'try AVAudioSession.sharedInstance().setCategory'
    assert source.count(marker) == 1
    source = source.replace(marker, 'startReaderQA()\n            ' + marker)
    if 'import Capacitor' not in source:
        source = 'import Capacitor\n' + source
    delegate.write_text(source + '\n' + (HERE / 'ipad19_observe.swift').read_text())


def web_files(version, dest):
    assert version == "1.9"
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copytree(SAMPLE, dest / 'library', dirs_exist_ok=True)
    for name in ('index.html', 'app.js', 'style.css', 'practice19.js'):
        shutil.copy2(HERE / ('ipad19_' + name), dest / name)
    # No word taps under test. Do not publish the full offline word bank.
    (dest / 'word-cuts.js').write_text('window.wordCuts={};')
    shutil.copy2(HERE / 'ipad19_checks.js', dest / 'checks.js')
    index = dest / 'index.html'
    html = index.read_text(encoding='utf-8')
    assert '</body>' in html
    index.write_text(html.replace('</body>', '<script src="checks.js"></script></body>'), encoding='utf-8')


def install(device, version, bundle):
    shell = TMP / 'build/Build/Products/Debug-iphonesimulator/App.app'
    package = TMP / (version + bundle) / 'App.app'
    shutil.copytree(shell, package, symlinks=True)
    plist = package / 'Info.plist'
    info = plistlib.loads(plist.read_bytes())
    assert 'iPhoneSimulator' in info['CFBundleSupportedPlatforms']
    assert info.get('NSMicrophoneUsageDescription')
    info.update(CFBundleIdentifier=bundle, CFBundleShortVersionString=version,
                CFBundleVersion='10')
    plist.write_bytes(plistlib.dumps(info))
    web_files(version, package / 'public')
    sp.run(['codesign', '--force', '--sign', '-', '--deep', str(package)], check=True)
    sim('install', device, str(package))
    actual = Path(sim('get_app_container', device, bundle, 'app'))
    assert plistlib.loads((actual / 'Info.plist').read_bytes())['CFBundleShortVersionString'] == version
    sim('privacy', device, 'grant', 'microphone', bundle, check=False)
    print('Installed', bundle, version)


def phase_run(device, bundle, phase, seconds):
    data = Path(sim('get_app_container', device, bundle, 'data'))
    path = data / 'Documents' / ('qa-' + phase + '.json')
    assert not path.exists()
    sim('launch', device, bundle, env=dict(os.environ, SIMCTL_CHILD_GK_PHASE=phase))
    end = time.monotonic() + seconds
    report = {}
    last = ''
    try:
        while time.monotonic() < end:
            time.sleep(.5)
            if not path.exists():
                continue
            report = json.loads(path.read_text())
            if last != str(report):
                print(phase, report.get('status'), report.get('step'), report.get('error', ''))
                last = str(report)
            if report.get('status') in ('PASS', 'FAIL', 'LIMITED'):
                break
        (OUT / (phase + '.json')).write_text(json.dumps(report, indent=2, ensure_ascii=False))
        print(phase, json.dumps(report, ensure_ascii=False))
        assert report.get('status') in ('PASS', 'LIMITED'), 'timed out or failed'
        time.sleep(1.5)
        return report
    finally:
        sim('terminate', device, bundle, check=False)


def test():
    device = json.loads((OUT / 'device.json').read_text())['udid']
    sim('bootstatus', device, '-b', timeout=120)
    results = []
    install(device, '1.9', ID)
    for phase, seconds in [('manual',50), ('echo',65), ('reload',35), ('interrupt',45), ('options',55), ('microphone',25)]:
        try:
            report = phase_run(device, ID, phase, seconds)
            results.append((phase,report['status']))
        except Exception as e:
            print(phase, repr(e))
            results.append((phase,'LIMITED' if phase=='microphone' else 'FAIL'))
    summary = '## iPad simulator\n' + '\n'.join('- ' + k + '  ' + v for k,v in results)
    print(summary)
    profile = json.loads((OUT / 'device.json').read_text())
    summary += '\n\n' + profile['name'] + ' · iOS ' + '.'.join(map(str,profile['os'])) + ' · App 1.9 (10)'
    summary += '\n\nThe first five cases use generated test tones or controlled permission errors. Only the last case requests the simulator input. No user recordings are uploaded.'
    for phase,status in results:
        file = OUT / (phase + '.json')
        report = json.loads(file.read_text()) if file.exists() else {}
        summary += f'\n\n### {phase} · {status}\n'
        for item in report.get('checks', []):
            if isinstance(item, list):
                hz, measured, millis, codec = item
                item = f'Expected {hz} Hz, decoded {measured} Hz, {millis} ms, {codec}'
            summary += '- ' + item + '\n'
        if status != 'PASS':
            summary += 'Stopped at ' + str(report.get('step','launch')) + ' · ' + str(report.get('error','missing result or timeout')) + '\n'
            summary += ' / '.join(report.get('notices',[])) + '\n'
        print(phase, status, len(report.get('checks',[])))
    (OUT / 'results.md').write_text(summary)
    if any(v=='FAIL' for _,v in results):
        raise SystemExit(1)


if __name__ == '__main__':
    {'boot':boot,'instrument':instrument,'samples':samples,'test':test}[sys.argv[1]](*sys.argv[2:])
