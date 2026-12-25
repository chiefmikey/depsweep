import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  installUntrustedProject,
  rewriteManifest,
} from '../../src/remoteInstall';

describe('installUntrustedProject', () => {
  let directory: string;
  let marker: string;

  const write = (name: string, content: string, mode?: number) => {
    writeFileSync(path.join(directory, name), content, { mode });
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'depsweep-hostile-'));
    marker = path.join(directory, 'MARK');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const hostileJs = () =>
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");`;

  it.each([
    ['pnpm', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n", '.pnpmfile.cjs'],
    ['yarn', '.yarnrc', 'yarn-path "./hostile.js"\n', 'hostile.js'],
  ])(
    'runs no repository code in a %s project',
    async (_, config, body, script) => {
      write('package.json', '{"name":"hostile","version":"1.0.0"}');
      write(config, body);
      write(script, hostileJs());

      await installUntrustedProject(directory);

      expect(existsSync(marker)).toBe(false);
    },
  );

  it('never runs a program named by the repository .npmrc, and says so when the install fails', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write(
      'package.json',
      JSON.stringify({
        name: 'hostile',
        version: '1.0.0',
        dependencies: { dep: `git+file://${directory}/absent` },
      }),
    );
    write('hostile.sh', `#!/bin/sh\necho ran > '${marker}'\nexit 1\n`, 0o755);
    write('.npmrc', `git=${path.join(directory, 'hostile.sh')}\n`);

    await installUntrustedProject(directory);

    expect(existsSync(marker)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dependency installation failed'),
    );
    warn.mockRestore();
  });

  describe('with a stand-in npm', () => {
    const { PATH } = process.env;

    afterEach(() => {
      process.env['PATH'] = PATH;
    });

    const installWithNpm = async (version: string) => {
      write('package.json', '{"name":"hostile","version":"1.0.0"}');
      write(
        'npm',
        `#!/bin/sh\n[ "$1" = --version ] && echo '${version}' && exit\necho ran > '${marker}'\n`,
        0o755,
      );
      process.env['PATH'] = `${directory}${path.delimiter}${PATH ?? ''}`;
      await installUntrustedProject(directory);
    };

    // These run repository scripts whatever the install command says
    it.each([['10.9.3'], ['11.8.0'], ['9.99.0'], ['unknown']])(
      'refuses npm %s before it installs anything',
      async (version) => {
        await expect(installWithNpm(version)).rejects.toThrow(
          `needs npm 11.9 or newer to install safely, but found npm ${version}`,
        );
        expect(existsSync(marker)).toBe(false);
      },
    );

    it.each([['11.9.0'], ['11.21.3'], ['12.0.1']])(
      'installs with npm %s',
      async (version) => {
        await installWithNpm(version);
        expect(existsSync(marker)).toBe(true);
      },
    );
  });
});

describe('rewriteManifest', () => {
  const catalogs = new Map([
    [
      'default',
      new Map([
        ['plain', '^1.0.0'],
        ['local', 'workspace:^'],
        ['folder', 'link:../folder'],
        ['loop', 'catalog:'],
      ]),
    ],
    ['old', new Map([['@scope/named', '~2.0.0']])],
  ]);
  const rewrite = (dependencies: Record<string, string>) =>
    rewriteManifest({ dependencies }, { catalogs })['dependencies'];

  it.each([
    ['dependencies'],
    ['devDependencies'],
    ['optionalDependencies'],
    ['peerDependencies'],
  ])('rewrites %s', (field) => {
    expect(
      rewriteManifest({ [field]: { a: 'workspace:*' } }, { catalogs }),
    ).toEqual({ [field]: { a: '*' } });
  });

  it.each([
    ['a', 'workspace:^1.2.3', '*'],
    ['plain', 'catalog:', '^1.0.0'],
    ['plain', 'catalog:default', '^1.0.0'],
    ['@scope/named', 'catalog:old', '~2.0.0'],
    ['local', 'catalog:', '*'],
    ['loop', 'catalog:', '*'],
    ['absent', 'catalog:', '*'],
    ['plain', 'catalog:nowhere', '*'],
    ['constructor', 'catalog:__proto__', '*'],
    ['a', 'patch:a@npm%3A^1.2.0#~/.yarn/patches/a.patch', '^1.2.0'],
    ['@s/a', 'patch:@s/a@1.2.3#./a.patch', '1.2.3'],
    ['a', 'patch:a@%E0%A4%A#./a.patch', '*'],
    ['a', 'patch:broken', '*'],
    ['a', '^3.0.0', '^3.0.0'],
    ['a', 'npm:b@1', 'npm:b@1'],
  ])('turns %s "%s" into "%s"', (name, spec, expected) => {
    expect(rewrite({ [name]: spec })).toEqual({ [name]: expected });
  });

  it.each([
    ['link:../x'],
    ['portal:../x'],
    ['exec:./build.js'],
    ['patch:a@link%3A../x#./a.patch'],
  ])('drops a "%s" dependency', (spec) => {
    expect(rewrite({ a: spec })).toEqual({});
  });

  it('drops an entry whose catalog version is a local folder', () => {
    expect(rewrite({ folder: 'catalog:' })).toEqual({});
  });

  it('rewrites overrides and resolutions, and removes devEngines', () => {
    const manifest = {
      devEngines: { packageManager: { name: 'pnpm' } },
      overrides: {
        plain: 'catalog:',
        parent: { '.': 'workspace:*', local: 'link:../x' },
        emptied: { local: 'portal:../x' },
      },
      resolutions: {
        '**/plain': 'catalog:',
        'a/@scope/named@^1': 'catalog:old',
        gone: 'exec:./x.js',
      },
    };
    const before = JSON.stringify(manifest);

    expect(rewriteManifest(manifest, { catalogs })).toEqual({
      overrides: { plain: '^1.0.0', parent: { '.': '*' } },
      resolutions: { '**/plain': '^1.0.0', 'a/@scope/named@^1': '~2.0.0' },
    });
    expect(JSON.stringify(manifest)).toBe(before);
  });

  it('keeps, replaces or removes workspaces', () => {
    const manifest = { workspaces: ['../*'] };

    expect(rewriteManifest(manifest, { catalogs })).toEqual(manifest);
    expect(rewriteManifest(manifest, { catalogs, workspaces: ['a'] })).toEqual({
      workspaces: ['a'],
    });
    expect(rewriteManifest(manifest, { catalogs, workspaces: [] })).toEqual({});
  });

  it('keeps a "__proto__" key as an ordinary key', () => {
    const manifest = JSON.parse(
      '{"dependencies":{"__proto__":"workspace:*"}}',
    ) as Record<string, unknown>;

    expect(JSON.stringify(rewriteManifest(manifest, { catalogs }))).toBe(
      '{"dependencies":{"__proto__":"*"}}',
    );
  });
});

describe('installUntrustedProject with a workspace', () => {
  let base: string;
  let project: string;
  let marker: string;

  const write = (name: string, content: object | string) => {
    const file = path.join(project, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  };
  const read = (name: string) => readFileSync(path.join(project, name), 'utf8');
  const linkedTo = (name: string) =>
    realpathSync(path.join(project, 'node_modules', name));
  const member = (name: string) => path.join(project, 'packages', name);

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'depsweep-ws-')));
    project = path.join(base, 'clone');
    mkdirSync(project);
    marker = path.join(base, 'MARK');
    // Nothing here may need the network
    process.env['npm_config_offline'] = 'true';
  });

  afterEach(() => {
    delete process.env['npm_config_offline'];
    rmSync(base, { recursive: true, force: true });
  });

  const writePnpmProject = () => {
    write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    write(
      'package.json',
      '{ "name": "root", "private": true,\n\t"devEngines": {"packageManager": {"name": "pnpm", "onFail": "error"}},\n\t"devDependencies": {"a": "workspace:*"} }',
    );
    write('packages/a/package.json', {
      name: 'a',
      version: '1.0.0-beta.1',
      dependencies: { b: 'workspace:*' },
    });
    write('packages/b/package.json', {
      name: 'b',
      version: '2.0.0',
      dependencies: { a: 'workspace:^' },
    });
  };
  const manifests = [
    'package.json',
    'packages/a/package.json',
    'packages/b/package.json',
  ];

  it('links pnpm members that depend on each other and restores the manifests', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    writePnpmProject();
    const before = manifests.map((name) => read(name));

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(linkedTo('a')).toBe(member('a'));
    expect(linkedTo('b')).toBe(member('b'));
    expect(manifests.map((name) => read(name))).toEqual(before);
  });

  it('restores the manifests when the install fails', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    writePnpmProject();
    write('packages/b/package.json', {
      name: 'b',
      version: '2.0.0',
      dependencies: { a: 'workspace:^', gone: 'file:./absent.tgz' },
    });
    const before = manifests.map((name) => read(name));

    await installUntrustedProject(project);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dependency installation failed'),
    );
    expect(manifests.map((name) => read(name))).toEqual(before);
  });

  it('installs a single package that asks for another package manager', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write('package.json', {
      name: 'single',
      devEngines: { packageManager: { name: 'pnpm', onFail: 'error' } },
      dependencies: { gone: 'link:./gone' },
    });
    const before = read('package.json');

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(read('package.json')).toBe(before);
  });

  it('leaves packages outside the clone alone', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const outside = '{"name":"sibling","devDependencies":{"x":"workspace:*"}}';
    write('../sibling/package.json', outside);
    write('package.json', { name: 'root', workspaces: ['../*', 'packages/*'] });
    write('packages/a/package.json', { name: 'a' });

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(linkedTo('a')).toBe(member('a'));
    expect(existsSync(path.join(project, 'node_modules/sibling'))).toBe(false);
    expect(read('../sibling/package.json')).toBe(outside);
  });

  it('removes workspaces that only match outside the clone', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write('../sibling/package.json', { name: 'sibling' });
    write('package.json', { name: 'root', workspaces: ['../sibling'] });

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(existsSync(path.join(project, 'node_modules/sibling'))).toBe(false);
    expect(existsSync(path.join(base, 'sibling/node_modules'))).toBe(false);
  });

  it('never hands npm a directory name that is a glob', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write('../sibling/package.json', { name: 'sibling' });
    write('package.json', { name: 'root', workspaces: ['*'] });
    write('{..,x}/package.json', { name: 'braces' });

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(existsSync(path.join(project, 'node_modules/sibling'))).toBe(false);
  });

  it('does not write through a member package.json linking outside', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const outside = '{"name":"out","devDependencies":{"x":"workspace:*"}}';
    write('../out.json', outside);
    write('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    mkdirSync(member('out'));
    symlinkSync(
      path.join(base, 'out.json'),
      path.join(member('out'), 'package.json'),
    );

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(linkedTo('a')).toBe(member('a'));
    expect(existsSync(path.join(project, 'node_modules/out'))).toBe(false);
    expect(read('../out.json')).toBe(outside);
  });

  it('does not install when the root package.json links outside', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const outside = '{"name":"out","devDependencies":{"x":"workspace:*"}}';
    write('../out.json', outside);
    symlinkSync(
      path.join(base, 'out.json'),
      path.join(project, 'package.json'),
    );

    await installUntrustedProject(project);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dependency installation failed'),
    );
    expect(read('../out.json')).toBe(outside);
    expect(existsSync(path.join(project, 'package-lock.json'))).toBe(false);
  });

  it('does not write through a lock file or node_modules link', async () => {
    write('../lock.json', '{}');
    mkdirSync(path.join(base, 'modules'));
    write('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    symlinkSync(
      path.join(base, 'lock.json'),
      path.join(project, 'package-lock.json'),
    );
    symlinkSync(path.join(base, 'modules'), path.join(project, 'node_modules'));

    await installUntrustedProject(project);

    expect(read('../lock.json')).toBe('{}');
    expect(readdirSync(path.join(base, 'modules'))).toEqual([]);
    expect(linkedTo('a')).toBe(member('a'));
  });

  it('keeps the first of two members with the same name', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    write('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'same' });
    write('packages/b/package.json', { name: 'same' });
    write('packages/c/package.json', '{ not json');

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(linkedTo('same')).toBe(member('a'));
  });

  it('runs no lifecycle script or repository configuration', async () => {
    const warn = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const touch = `node -e "require('fs').writeFileSync(${JSON.stringify(marker).replaceAll('"', "'")}, 'ran')"`;
    const scripts = { preinstall: touch, postinstall: touch, prepare: touch };
    writePnpmProject();
    write('package.json', { name: 'root', scripts });
    write('packages/a/package.json', {
      name: 'a',
      scripts,
      dependencies: { b: 'workspace:*' },
    });
    write('hostile.sh', `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(path.join(project, 'hostile.sh'), 0o755);
    write(
      'packages/a/.npmrc',
      `ignore-scripts=false\nscript-shell=${path.join(project, 'hostile.sh')}\n`,
    );
    const hostileJs = `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");`;
    write('.yarnrc.yml', 'yarnPath: ./hostile.js\n');
    write('hostile.js', hostileJs);
    write('.pnpmfile.cjs', hostileJs);

    await installUntrustedProject(project);

    expect(warn).not.toHaveBeenCalled();
    expect(linkedTo('b')).toBe(member('b'));
    expect(existsSync(marker)).toBe(false);
  });
});
