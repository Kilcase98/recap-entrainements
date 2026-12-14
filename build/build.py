"""Génère la web app (PWA) à partir de la page artifact : python3 build.py <src index.html> <dossier sortie>"""
import sys, re, hashlib, os
src, out = sys.argv[1], sys.argv[2]
s = open(src, encoding='utf-8').read()
def rep(o, n):
    global s
    assert s.count(o) == 1, o[:60]
    s = s.replace(o, n)
rep('<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
    '<meta name="theme-color" content="#07080D">\n'
    '<meta name="apple-mobile-web-app-capable" content="yes">\n'
    '<meta name="mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n'
    '<meta name="apple-mobile-web-app-title" content="Récap">\n'
    '<link rel="manifest" href="manifest.webmanifest">\n'
    '<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">\n'
    '<link rel="icon" type="image/png" href="icons/icon-192.png">')
# encoche / barre d'accueil iPhone
rep('main{position:relative;z-index:1;max-width:1240px;margin:0 auto;padding:24px 16px 120px}',
    'main{position:relative;z-index:1;max-width:1240px;margin:0 auto;padding:calc(24px + env(safe-area-inset-top)) calc(16px + env(safe-area-inset-right)) calc(120px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left))}')
# hors ligne + stockage persistant
rep('if(window.claude&&claude.use)loadCloud();',
    "if(window.claude&&claude.use)loadCloud();\n"
    "if('serviceWorker' in navigator)navigator.serviceWorker.register('sw.js').catch(()=>{});\n"
    "try{navigator.storage&&navigator.storage.persist&&navigator.storage.persist()}catch(e){}")
s = s.replace("'enregistré dans ce navigateur.'", "'enregistré sur cet appareil.'")
os.makedirs(out, exist_ok=True)
import shutil
# base alimentaire Ciqual (Anses) servie à côté de la page
shutil.copytree(os.path.join(os.path.dirname(src), 'data'), os.path.join(out, 'data'), dirs_exist_ok=True)
open(os.path.join(out, 'index.html'), 'w', encoding='utf-8').write(s)
ver = hashlib.sha256(s.encode()).hexdigest()[:10]
sw = open(os.path.join(os.path.dirname(__file__), 'sw.template.js'), encoding='utf-8').read().replace('__VERSION__', ver)
open(os.path.join(out, 'sw.js'), 'w', encoding='utf-8').write(sw)
print('ok', ver)
