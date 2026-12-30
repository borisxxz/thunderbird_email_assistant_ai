"""Validate an XPI pair and publish the CNB feed locally only after the asset is readable."""
from pathlib import Path
import hashlib
import io
import json
import sys
import time
from urllib.request import urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
REPO = 'thunderbird_email_assistant_ai'
SLUG = 'email_assistant'
MANIFEST = json.loads((ROOT / 'manifest.json').read_text(encoding='utf8'))
GECKO = MANIFEST['browser_specific_settings']['gecko']
VERSION = MANIFEST['version']
TAG = 'v' + VERSION
STEM = SLUG + '-' + VERSION
BASE = 'https://cnb.cool/boris007/' + REPO + '/-/'
CNB = BASE + 'git/raw/main/updates-cnb.json'
GITHUB = 'https://github.com/borisxxz/' + REPO


def check(ok, message):
    if not ok:
        raise ValueError(message)


def verify(data, channel):
    with ZipFile(io.BytesIO(data)) as z:
        names = [f.filename for f in z.infolist() if not f.is_dir()]
        check(len(names) == len(set(names)) and 'manifest.json' in names, 'invalid XPI members')
        check(sum(f.file_size for f in z.infolist()) <= 32 * 1024 * 1024, 'unexpected XPI size')
        check(z.testzip() is None, 'corrupt XPI')
        item = json.loads(z.read('manifest.json'))
        feed = item['browser_specific_settings']['gecko']['update_url']
        expected = GITHUB + '/releases/latest/download/updates.json' if channel == 'github' else CNB
        check(feed == expected, 'wrong update channel')
        item['browser_specific_settings']['gecko']['update_url'] = GECKO['update_url']
        check(item == MANIFEST, 'manifest, version, permissions or ID changed')
        required = set(MANIFEST['icons'].values())
        background = MANIFEST['background']
        required.update(background.get('scripts', []))
        if 'page' in background:
            required.update([background['page'], 'background-bundle.js'])
        for api in MANIFEST.get('experiment_apis', {}).values():
            required.update([api['parent']['script'], api['schema']])
        check(required <= set(names), 'missing extension entry')
        return {name: hashlib.sha256(z.read(name)).hexdigest() for name in names if name != 'manifest.json'}


def asset(channel):
    return STEM + '-' + channel + '.xpi'


def update(channel):
    prefix = GITHUB + '/' if channel == 'github' else BASE
    url = prefix + 'releases/download/' + TAG + '/' + asset(channel)
    return {'addons': {GECKO['id']: {'updates': [{'version': VERSION, 'update_link': url}]}}}


def inspect(folder):
    github = (folder / asset('github')).read_bytes()
    cnb = (folder / asset('cnb')).read_bytes()
    check(verify(github, 'github') == verify(cnb, 'cnb'), 'different files across channels')
    check((folder / (STEM + '.zip')).read_bytes() == github, 'ZIP is not the GitHub build')
    check(json.loads((folder / 'updates.json').read_bytes()) == update('github'), 'invalid GitHub feed')


def promote(reference):
    files = verify(reference.read_bytes(), 'cnb')
    obj = update('cnb')
    url = obj['addons'][GECKO['id']]['updates'][0]['update_link']
    for attempt in range(15):
        try:
            with urlopen(url, timeout=12) as response:
                check(response.status == 200 and response.url.startswith('https://'), 'unexpected download response')
                data = response.read(8 * 1024 * 1024 + 1)
                check(len(data) <= 8 * 1024 * 1024, 'unexpected download size')
            break
        except OSError:
            if attempt == 14:
                raise RuntimeError('CNB XPI unavailable. Kept the previous feed.') from None
            time.sleep(10)
    check(files == verify(data, 'cnb'), 'CNB contents differ from staged release')
    dest = ROOT / 'updates-cnb.json'
    current = json.loads(dest.read_bytes())
    if current != obj:
        previous = current['addons'][GECKO['id']]['updates'][0]['version']
        check(tuple(map(int, previous.split('.'))) < tuple(map(int, VERSION.split('.'))), 'refuse downgrade')
        dest.write_bytes((json.dumps(obj, indent=2) + '\n').encode('utf8'))
    print('Verified', asset('cnb'), hashlib.sha256(data).hexdigest())


if __name__ == '__main__':
    check(len(sys.argv) == 3 and sys.argv[1] in {'inspect', 'promote'}, 'use inspect FOLDER or promote CNB_XPI')
    (inspect if sys.argv[1] == 'inspect' else promote)(Path(sys.argv[2]))
