"""Shared portable release builder. Only include application sources, locked dependencies and runtime assets."""

import base64
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen
import zipfile


ROOT = Path(__file__).resolve().parents[1]
LGPL_SHA = 'e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118'
MAC_FF = {
    'ffmpeg': '8iBwGbha0ewEF7dtWyrjXmi/V+PiR2srVLA57C0N+hsRhkk1+lA7quVW8cdemHOjp3clgICJS/r0+NToK1B3Ow==',
    'ffprobe': 'gVl+2bQ3Inuh/1Zq3Y8iWeRIbqttat45qWqlvzEvKFUuyzGiOBFCZtc6720NUMw7wBX+kMLcAw+ya3gt/muW0Q==',
}
LINUX_FF = {
    'ffmpeg': 'aNMGg6wt+Fj4KMZfIGbUe0EzJlBq1kD8JZdt4OaqFfEL/s7N93Dnsir+gwOkgjw108EhLbRtW5IxaOSeXJDssQ==',
    'ffprobe': 'isieiFAUC86jw3zAENXl1dbC6OtIKsyAFfQmMoT7WxILiz+zoDTkdZaQUT+ALInQZvkjn+2w5CK6SU4Be6cedw==',
}
MODES = {'00-环境自检': 'check', '01-本机启动': 'local', '02-局域网启动': 'lan', '03-停机备份': 'backup'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def cached(cache, name, url, expected, alg='sha256'):
    path = cache / name
    if not path.exists():
        with urlopen(url, timeout=120) as response:
            require(response.geturl().startswith('https://'), 'Insecure redirect')
            data = response.read()
        require(hashlib.new(alg, data).hexdigest() == expected, f'Invalid download: {name}')
        with path.open('xb') as f:
            f.write(data)
    with path.open('rb') as f:
        require(hashlib.file_digest(f, alg).hexdigest() == expected, f'Invalid cache: {name}')
    return path


def macho(name, data):
    magic, cpu, subtype, kind, count = struct.unpack_from('<5I', data)
    require((magic, cpu, subtype & 0xffffff) == (0xfeedfacf, 0x01000007, 3), f'Not x86_64: {name}')
    require(kind == (8 if name.endswith('.node') else 6 if name.endswith('.dylib') else 2), name)
    pos = 32
    minimum = None
    for _ in range(count):
        cmd, length = struct.unpack_from('<II', data, pos)
        if cmd in (36, 50):
            minimum = struct.unpack_from('<I', data, pos + (12 if cmd == 50 else 8))[0]
        if cmd in (12, 0x80000018, 0x8000001f):
            offset = struct.unpack_from('<I', data, pos + 8)[0]
            dep = data[pos + offset:pos + length].split(b'\0')[0].decode()
            require(dep.startswith(('/usr/lib/', '/System/Library/', '@rpath/libvips-cpp.')), dep)
        pos += length
    require(minimum and minimum <= 0x0d0500, f'Unsupported minimum macOS: {name}')
    print(f"Intel x86_64 macOS {minimum >> 16}.{minimum >> 8 & 255}: {name}")


def elf(name, data):
    require(data[:6] == b'\x7fELF\x02\x01' and struct.unpack_from('<H', data, 18)[0] == 62, name)
    versions = re.findall(rb'GLIBC_([0-9.]+)\x00', data)
    minimum = max(tuple(map(int, ver.split(b'.'))) for ver in versions)
    require(minimum <= (2, 28), f'Unexpected glibc version: {name}')
    print('ELF x86_64, GLIBC ' + '.'.join(map(str, minimum)) + ': ' + name)


def install(temp, platform):
    for file in ('package.json', 'package-lock.json', 'server/package.json', 'client/package.json'):
        (temp / file).parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / file, temp / file)
    subprocess.run([shutil.which('npm'), 'ci', '--workspace=server', '--omit=dev', '--include=optional',
                    '--os=' + platform, '--cpu=x64', '--ignore-scripts', '--no-audit', '--no-fund',
                    '--prefer-offline'], cwd=temp, check=True)
    require(not (temp / 'server/node_modules').exists(), 'Review nested workspace dependencies')


def build(temp, out, version, linux, title, cache):
    platform = 'linux' if linux else 'darwin'
    source = ROOT / 'deploy' / ('linux-x64' if linux else 'mac-intel')
    node = f'node-v24.24.0-{platform}-x64'
    node_sha = ('e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17' if linux else
                '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272')
    hashes = {}
    names = set()
    native = []
    packages = {}
    lock = json.loads((ROOT / 'package-lock.json').read_text('utf-8'))['packages']
    with (tarfile.open(out, 'x:gz', compresslevel=3) if linux else zipfile.ZipFile(out, mode='x')) as archive:
        def add(name, data, executable=False):
            path = PurePosixPath(name)
            require(not path.is_absolute() and '..' not in path.parts and '\\' not in name, name)
            require(name.casefold() not in names, f'Duplicate name: {name}')
            names.add(name.casefold())
            require(not re.search(r'(?i)(\.sqlite.*|\.db|\.pem|\.key|\.env.*|\.exe|\.cmd|\.dll|\.bat|\.ps1|\.log)$', name), name)
            if name.endswith(('.node', '.dylib')) or '.so.' in name or name.startswith('runtime/bin/'):
                (elf if linux else macho)(name, data)
                native.append(name)
                executable = True
            mode = 0o755 if executable else 0o644
            if linux:
                info = tarfile.TarInfo(f'{title}/{name}')
                info.size, info.mode = len(data), mode
                info.mtime = 1797897600
                archive.addfile(info, io.BytesIO(data))
            else:
                info = zipfile.ZipInfo(f'{title}/{name}', date_time=(2026, 12, 22, 0, 0, 0))
                info.create_system = 3
                info.external_attr = (0o100000 | mode) << 16
                archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
            hashes[name] = hashlib.sha256(data).hexdigest()

        if linux:
            add('yingtai', (source / 'yingtai').read_text('utf-8').encode(), True)
            add('README.md', (source / 'README.md').read_bytes())
            add('yingtai.service.example', (source / 'yingtai.service.example').read_bytes())
        else:
            entry = (source / 'entry.sh').read_text('utf-8')
            for name, mode in MODES.items():
                add(name + '.command', entry.replace('@MODE@', mode).encode(), True)
            add('先读我.txt', (source / '先读我.txt').read_bytes())
        add('relay.nginx.conf.example', (ROOT / 'deploy/mac-intel/relay.nginx.conf.example').read_bytes())
        for name in ('launch.mjs', 'site.mjs'):
            add('deploy/portable/' + name, (ROOT / 'deploy/portable' / name).read_bytes())
        video = (ROOT / 'VIDEO.md').read_text('utf-8').split('## 图片怎样发送\n', 1)[1].split('\n## ', 1)[0]
        video = re.sub('```nginx.*?```', '参见同目录 relay.nginx.conf.example（一体版，端口 17425）。', video, flags=re.S)
        video = video.split('旧部署仍可用')[0] + '\n\n### 私有对象存储' + video.split('### 私有对象存储')[1]
        add('视频参考图说明.txt', video.strip().encode())
        add('LICENSE', (ROOT / 'LICENSE').read_bytes())
        add('package.json', b'{"name":"yingtai-canvas","private":true,"license":"MIT","type":"module"}\n')
        files = subprocess.check_output(['git', 'ls-files', '-z', 'server/src', 'server/samples', 'shared'], cwd=ROOT)
        for name in sorted(files.decode().strip('\0').split('\0')) + ['client/lan-access.ts']:
            require(name.endswith(('.ts', '.webp')), name)
            add(name, (ROOT / name).read_bytes())
        require((ROOT / 'client/dist/index.html').is_file(), 'Build client first')
        for path in sorted((ROOT / 'client/dist').rglob('*')):
            if path.is_file():
                name = path.relative_to(ROOT).as_posix()
                require(re.fullmatch(r'client/dist/(index\.html|assets/[\w.-]+\.(js|css))', name), name)
                add(name, path.read_bytes())
        for folder, dirs, files in os.walk(temp / 'node_modules'):
            path = Path(folder)
            dirs[:] = sorted(d for d in dirs if d not in ('.bin', '@studio') and 'linuxmusl-' not in d)
            require(not path.is_symlink() and not path.is_junction(), str(path))
            key = path.relative_to(temp).as_posix()
            if key in lock:
                meta = json.loads((path / 'package.json').read_text('utf-8'))
                require(meta['version'] == lock[key]['version'], key)
                packages[key] = [meta['version'], meta.get('license')]
            for file in sorted(files):
                if file != '.package-lock.json':
                    require(not (path / file).is_symlink(), file)
                    add(key + '/' + file, (path / file).read_bytes())
        for package in ('react', 'react-dom', 'scheduler', '@phosphor-icons/react', 'fflate'):
            add('notices/' + package + '/LICENSE', (ROOT / 'node_modules' / package / 'LICENSE').read_bytes())
        add('notices/dependencies.json', json.dumps(packages, indent=2).encode())
        add('notices/LGPL-3.0.txt', cached(cache, 'LGPL-3.0.txt', 'https://www.gnu.org/licenses/lgpl-3.0.txt', LGPL_SHA).read_bytes())
        add('notices/SOURCES.txt', (
            'Node.js https://nodejs.org/dist/v24.24.0/\n'
            'Sharp https://github.com/lovell/sharp/tree/v0.34.5\n'
            'libvips https://github.com/libvips/libvips/tree/v8.17.3\n'
            'libvips build https://github.com/lovell/sharp-libvips/tree/v1.2.4\n'
            'FFmpeg and FFprobe are separate, unmodified GPL tools. See their LICENSE and BUILDINFO.json.\n'
            'The matching source and build URLs are under sourceCode and upstream.buildInfo in each BUILDINFO.json.\n'
        ).encode())
        file = node + ('.tar.xz' if linux else '.tar.gz')
        with tarfile.open(cached(cache, file, 'https://nodejs.org/dist/v24.24.0/' + file, node_sha)) as t:
            add('runtime/bin/node', t.extractfile(node + '/bin/node').read())
            add('notices/node/LICENSE', t.extractfile(node + '/LICENSE').read())
        for tool, digest in (LINUX_FF if linux else MAC_FF).items():
            name = f'{tool}-{platform}-x64'
            tgz = name + '-9.0.2.tgz'
            url = f'https://registry.npmjs.org/@seankit/{name}/-/{tgz}'
            with tarfile.open(cached(cache, 'seankit-' + tgz, url, base64.b64decode(digest).hex(), 'sha512')) as t:
                for extra in ('LICENSE', 'BUILDINFO.json', 'README.md'):
                    add(f'notices/{tool}/{extra}', t.extractfile('package/' + extra).read())
                info = json.load(t.extractfile('package/BUILDINFO.json'))
                content = t.extractfile('package/bin/' + tool).read()
                require(hashlib.sha256(content).hexdigest() == info['binary']['sha256'], tool)
                add('runtime/bin/' + tool, content)
                del content
        require(len(native) == 5 and any(n.endswith('.node') for n in native) and any('libvips-cpp' in n for n in native), native)
        clip = temp / 'check.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x177157:size=160x96:rate=4:duration=1',
                        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', '-map_metadata', '-1', str(clip)], check=True)
        add('check.mp4', clip.read_bytes())
        add('manifest.json', json.dumps({'version': version, 'files': hashes}, sort_keys=True, indent=2).encode())
    verified = set()
    with (tarfile.open(out, 'r|gz') if linux else zipfile.ZipFile(out)) as archive:
        for info in (archive if linux else archive.infolist()):
            key = (info.name if linux else info.filename).split('/', 1)[1]
            digest = (hashlib.file_digest(archive.extractfile(info), 'sha256') if linux else hashlib.sha256(archive.read(info)))
            require(digest.hexdigest() == hashes[key], key)
            if key == 'yingtai' or key.endswith('.command') or key.startswith('runtime/bin/'):
                require((info.mode if linux else info.external_attr >> 16) & 0o777 == 0o755, key)
            verified.add(key)
    require(verified == hashes.keys(), 'Incomplete archive')
    print(f'Verified {len(hashes)} files / {len(packages)} packages / {out.stat().st_size} bytes')


def main(linux):
    output = ROOT / 'output' / ('linux-x64' if linux else 'mac-intel')
    cache = output / 'vendor'
    cache.mkdir(parents=True, exist_ok=True)
    title = 'yingtai-canvas' if linux else 'Yingtai-Mac-Intel'
    version = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=ROOT, text=True).strip()
    if subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT):
        version += '-test'
    dest = output / (f'{title}-linux-x86_64-{version}.tar.gz' if linux else f'{title}-{version}.zip')
    require(not dest.exists(), f'Archive already exists: {dest}')
    with tempfile.TemporaryDirectory(prefix='portable-build-', dir=output) as folder:
        temp = Path(folder)
        install(temp, 'linux' if linux else 'darwin')
        archive = temp / dest.name
        build(temp, archive, version, linux, title, cache)
        archive.rename(dest)
    with dest.open('rb') as f:
        digest = hashlib.file_digest(f, 'sha256').hexdigest()
    dest.with_name(dest.name + '.sha256').write_text(f'{digest}  {dest.name}\n', 'ascii', newline='\n')
    print(dest, digest)
