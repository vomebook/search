const fs=require('fs');
const path=require('path');
const vm=require('vm');
const { readSearchAppSource } = require('../../support/search_app_source');
const assert=require('assert');
const {test,run}=require('../../support/test_harness');
const {searchTestProjects}=require('../../support/search_test_projects');

// Folder selection helpers moved to static/search/sidebar/domain/folder-selection.js; expose the
// project's own module under the original names so the host functions use it too.
const folderSelectionNames=['folderPathCovered','createFolderSelectionLookup','folderSelectionState','applyFolderSelectionToNode'];
const folderSelectionSources=new Map();
const projectRoots=new Map();
function install(source,c,names) {
  for(const name of names) {
    if (['normalizeFolderSelection','persistFolderSelection'].includes(name)) {
      require('../../support/sidebar_fixture').installSidebarTree(projectRoots.get(source), c);
      continue;
    }
    if(folderSelectionNames.includes(name)) {
      if(!c.VoiceOfMLSearchFolderSelection) vm.runInContext(folderSelectionSources.get(source),c);
      assert.strictEqual(typeof c.VoiceOfMLSearchFolderSelection[name],'function',name);
      c[name]=c.VoiceOfMLSearchFolderSelection[name];continue;
    }
    const match=source.match(new RegExp('^function '+name+'\\([^]*?^}', 'm'));
    assert(match,name);vm.runInContext(match[0],c);
  }
}

for(const {name:project,root} of searchTestProjects()) {
  const source=readSearchAppSource(root);
  projectRoots.set(source,root);
  folderSelectionSources.set(source,fs.readFileSync(path.join(root,'static/search/sidebar/domain/folder-selection.js'),'utf8'));
  function keysFixture() {
    const c={STATE:{mode:'global',repoFull:'',query:'book',filterMinSize:null,filterMaxSize:null,
      sort:'relevance',searchFolders:true,exact:true,useLocalMode:true,pageSize:100,
      filterRepos:[],filterExtensions:[],filterFolderSelfs:[],filterFolderSubtrees:[]},
      DOM:{sortSelect:{value:'relevance'}},searchViewKeyMemo:null,encodes:0};
    c.stableSearchStringify=data=>{c.encodes++;return JSON.stringify(data)};
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(path.join(root,'static/search/positions/domain/view-key.js'),'utf8'),c);
    install(source,c,['sameSearchFilterValues','getSearchViewKey']);return c;
  }
  test(project+' unchanged view keys encode once and detect aliased in-place edits',()=>{
    const c=keysFixture(), aliases=Array.from({length:5000},(_,i)=>'docs/'+i);
    c.STATE.filterFolderSelfs=aliases;
    const first=c.getSearchViewKey();for(let i=0;i<100;i++) assert.strictEqual(c.getSearchViewKey(),first);
    assert.strictEqual(c.encodes,1);
    aliases[4999]='changed';assert.notStrictEqual(c.getSearchViewKey(),first);assert.strictEqual(c.encodes,2);
    aliases.push('extra');c.getSearchViewKey();assert.strictEqual(c.encodes,3);
    aliases.pop();c.getSearchViewKey();assert.strictEqual(c.encodes,4);
  });
  test(project+' every result-affecting option changes its view key and layout does not',()=>{
    const c=keysFixture();
    for(const [field,value] of Object.entries({mode:'repo',repoFull:'VoiceOfML/Test',query:'new',
      filterMinSize:0,filterMaxSize:1,searchFolders:false,exact:false,pageSize:50,
      filterRepos:['repo'],filterExtensions:['txt'],filterFolderSelfs:['a'],filterFolderSubtrees:['b']})) {
      const old=c.getSearchViewKey(),previous=c.STATE[field];c.STATE[field]=value;
      assert.notStrictEqual(c.getSearchViewKey(),old,field);c.STATE[field]=previous;
    }
    const old=c.getSearchViewKey();c.STATE.sort='name';c.DOM.sortSelect.value='name';
    assert.notStrictEqual(c.getSearchViewKey(),old);
    if(project==='github-Search') {const old=c.getSearchViewKey();c.STATE.useLocalMode=false;assert.notStrictEqual(c.getSearchViewKey(),old);}
    const current=c.getSearchViewKey();c.STATE.isDark=true;c.STATE.leftSidebarOpen=false;c.STATE.page=2;
    assert.strictEqual(c.getSearchViewKey(),current);
  });
  test(project+' directory selection visits each node once including deep chains',()=>{
    const c=vm.createContext({STATE:{folderTree:[]},Set,Map});
    install(source,c,['folderPathCovered','createFolderSelectionLookup','normalizeFolderSelection']);
    let root={path:'r',hasChildren:false,hasDirectFiles:true,children:[]};
    for(let i=0;i<128;i++) root={path:'r'+i,hasChildren:true,hasDirectFiles:false,children:[root]};
    let reads=0;
    const count=node=>{
      const children=node.children;
      Object.defineProperty(node,'children',{get(){reads++;return children}});
      children.forEach(count);
    };
    count(root);c.STATE.folderTree=[root];
    const lookup=c.createFolderSelectionLookup([root],new Set(),new Set());
    assert.strictEqual(lookup.size,129);assert(reads<=129*5,reads);
    reads=0;c.normalizeFolderSelection(new Set(),new Set());assert(reads<=129*5,reads);
  });
  test(project+' folder merging preserves path order and duplicates without repeated array scans',()=>{
    const c=vm.createContext({Set});install(source,c,['mergeFolderFilters']);
    const selfs=['','a','a','__proto__','\u6587\u5316'],subtrees=['a','ab','ab','','constructor','\u6587\u5316'];
    const before=selfs.slice();
    selfs.indexOf=selfs.includes=()=>{throw Error('linear membership scan')};
    assert.deepStrictEqual(Array.from(c.mergeFolderFilters(selfs,subtrees)),
      ['', 'a','a','__proto__','\u6587\u5316','ab','ab','constructor']);
    assert.deepStrictEqual(selfs.slice(),before);
    assert.deepStrictEqual(Array.from(c.mergeFolderFilters(null,subtrees)),subtrees);
    assert.deepStrictEqual(Array.from(c.mergeFolderFilters(selfs,null)),before);
    assert.deepStrictEqual(Array.from(c.mergeFolderFilters(null,null)),[]);
  });
  test(project+' persisted folder projection retains root files and normalized membership',()=>{
    let searches=0,toasts=0;
    const c=vm.createContext({Set,Map,STATE:{folderTree:[],filterRepos:[],filterExtensions:[]},
      updateFilterCancelButtons:()=>{},syncStateToURL:()=>{},scheduleFilterSearch:()=>{searches++},
      showToast:()=>{toasts++}});
    install(source,c,['persistFolderSelection']);
    c.persistFolderSelection(new Set(['a','a/b','ab','']),new Set(['','a','x']));
    assert.deepStrictEqual(Array.from(c.STATE.filterFolderSubtrees),['a','ab','']);
    assert.deepStrictEqual(Array.from(c.STATE.filterFolderSelfs),['','x']);
    const builder=project==='github-Search'?'buildLocalSearchParams':'buildCurrentSearchBody';
    install(source,c,['rawFolderFilterPath','rawFolderFilterPaths','rawFolderSubtreePaths','mergeFolderFilters',builder,
      ...(project==='github-Search'?[]:['buildSearchApiBody','applySearchBodyCollectionFilters'])]);
    c.DOM={sortSelect:{value:'relevance'}};c.normalizeSearchSort=sort=>sort;
    assert.deepStrictEqual(Array.from(c[builder](1).folders),['','x','a','ab']);
    assert.strictEqual(searches,1);
    const {filterFolderSelfs, filterFolderSubtrees}=c.STATE;
    c.persistFolderSelection(new Set(Array.from({length:10001},(_,i)=>'p'+i)),new Set());
    assert.strictEqual(c.STATE.filterFolderSelfs,filterFolderSelfs);
    assert.strictEqual(c.STATE.filterFolderSubtrees,filterFolderSubtrees);
    assert.strictEqual(searches,1);assert.strictEqual(toasts,1);
  });
}
run('search/interaction-state');
