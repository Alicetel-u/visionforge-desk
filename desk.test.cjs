const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8');
const script = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

function mockRepository(seed = {}) {
    let head = 'initial';
    let serial = 0;
    const commits = new Map([[head, { parent: null, tree: head }]]);
    const trees = new Map([[head, new Map(Object.entries(seed).map(([key, value]) => [key, JSON.stringify(value)]))]]);
    const repository = {
        writes: 0,
        refEdit: null,
        refFailure: false,
        read(path) {
            const value = trees.get(commits.get(head).tree).get(path);
            return value === undefined ? null : JSON.parse(value);
        },
        externalWrite(path, value) {
            const next = 'external-' + ++serial;
            const tree = new Map(trees.get(commits.get(head).tree));
            tree.set(path, JSON.stringify(value));
            trees.set(next, tree);
            commits.set(next, { parent: head, tree: next });
            head = next;
        },
        async fetch(input, options = {}) {
            const url = new URL(input);
            assert.equal(url.hostname, 'api.github.com');
            const route = url.pathname.split('/').slice(4).join('/');
            const body = options.body && JSON.parse(options.body);
            const json = value => Response.json(value);
            if(!route) return json({default_branch: 'main'});
            if(route === 'git/ref/heads/main') return json({object: {sha: head}});
            if(route.startsWith('contents/')){
                const ref = url.searchParams.get('ref') || head;
                const data = trees.get(commits.get(ref).tree).get(route.slice(9));
                return data === undefined ? new Response(null, {status: 404}) : new Response(data);
            }
            if(route.startsWith('git/commits/')) return json({tree: {sha: commits.get(route.slice(12)).tree}});
            if(route === 'git/trees'){
                const sha = 'tree-' + ++serial;
                const next = new Map(trees.get(body.base_tree));
                for(const file of body.tree){
                    if(file.sha === null) next.delete(file.path);
                    else next.set(file.path, file.content);
                }
                trees.set(sha, next);
                return json({sha});
            }
            if(route === 'git/commits'){
                const sha = 'commit-' + ++serial;
                commits.set(sha, {tree: body.tree, parent: body.parents[0]});
                return json({sha});
            }
            if(route === 'git/refs/heads/main'){
                if(repository.refEdit){
                    const edit = repository.refEdit;
                    repository.refEdit = null;
                    edit();
                }
                if(repository.refFailure) return new Response(null, {status: 503});
                if(commits.get(body.sha).parent !== head) return new Response(null, {status: 422});
                head = body.sha;
                repository.writes++;
                return json({object: {sha: head}});
            }
            throw Error('Unexpected mock route ' + route);
        },
    };
    return repository;
}

function load(repository) {
    const context = vm.createContext({
        fetch: repository.fetch, localStorage: {getItem: () => ''},
        document: {getElementById: () => null}, structuredClone, console,
        setTimeout, clearTimeout,
    });
    vm.runInContext(script.slice(0, script.lastIndexOf("document.getElementById('settingsBtn').onclick")), context);
    return code => vm.runInContext(code, context);
}

test('script splitting preserves standalone directions and Japanese text', () => {
    const run = load(mockRepository());
    const blocks = run(`splitScript('字幕１（画像１）\\r\\n\\r\\n（追記）\\r\\n\\r\\n字幕２')`);
    assert.deepEqual(Array.from(blocks, ({text, note}) => [text, note]), [['字幕１', '画像１\n追記'], ['字幕２', '']]);
});

test('draft, send, reload and delete keep the request and index together', async () => {
    const repo = mockRepository();
    const run = load(repo);
    const path = 'requests/test/request.json';
    const index = 'requests/index.json';
    await run(`saveRequest({id:'test', title:'テスト依頼', status:'draft', blocks:splitScript('字幕')}, 'draft')`);
    assert.equal(repo.read(path).status, 'draft');
    assert.equal(repo.read(index)[0].status, 'draft');
    await run(`(async () => { const req = await loadRequest('test'); req.status = 'received'; await saveRequest(req, 'submit'); })()`);
    assert.equal(repo.read(path).status, 'received');
    assert.equal(repo.read(index)[0].status, 'received');
    await run(`loadRequest('test').then(req => updateRequestFiles(req.id, requestVersions.get(req), null, 'delete'))`);
    assert.equal(repo.read(path), null);
    assert.deepEqual(repo.read(index), []);
});

test('concurrent additions survive a non-fast-forward retry', async () => {
    const repo = mockRepository();
    const run = load(repo);
    repo.refEdit = () => repo.externalWrite('requests/index.json', [{id:'other'}]);
    await run(`saveRequest({id:'test', title:'テスト', status:'draft', blocks:[]}, 'draft')`);
    assert.deepEqual(repo.read('requests/index.json').map(x => x.id), ['test', 'other']);
    assert.equal(repo.writes, 1);
});

test('concurrent edits to the same request and failed commits do not overwrite data', async () => {
    const path = 'requests/test/request.json';
    const original = {id:'test', title:'original', blocks:[], replies:[]};
    const repo = mockRepository({[path]: original});
    const run = load(repo);
    await run(`var req; loadRequest('test').then(value => { req = value; })`);
    repo.refFailure = true;
    await assert.rejects(run(`req.title = 'local'; saveRequest(req, 'update')`), /503/);
    assert.equal(repo.read(path).title, 'original');
    assert.equal(repo.read('requests/index.json'), null);
    repo.refFailure = false;
    repo.refEdit = () => repo.externalWrite(path, {...original, replies:['concurrent']});
    await assert.rejects(run(`saveRequest(req, 'update')`), /別の画面で更新/);
    assert.deepEqual(repo.read(path).replies, ['concurrent']);
    assert.equal(repo.writes, 0);
});

test('debounced fields are saved together and retained for retry', async () => {
    const path = 'requests/test/request.json';
    const repo = mockRepository({[path]: {id:'test', title:'before', blocks:[{id:'b1', text:'before'}]}});
    const run = load(repo);
    await run(`loadRequest('test').then(req => { detailState = {req, pending:{b1:{text:'after', note:'指示'}}, titlePending:'新しい題名'}; })`);
    repo.refFailure = true;
    assert.equal(await run('flushPending()'), false);
    repo.refFailure = false;
    assert.equal(await run('flushPending()'), true);
    assert.equal(repo.writes, 1);
    assert.equal(repo.read(path).title, '新しい題名');
    assert.equal(repo.read(path).blocks[0].note, '指示');
    assert.equal(repo.read(path).changes.length, 2);
});

module.exports = { mockRepository };
