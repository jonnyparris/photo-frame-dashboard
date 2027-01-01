// Photos: full-bleed editorial slideshow with layout modes.
(function () {
  'use strict';
  var D = window.DATA;
  var V = { el: null, show: null, layout: 'auto', loud: false };
  var LAYOUTS = [['auto', 'Auto'], ['cover', 'Cover'], ['pair', 'Pair'], ['collage', 'Collage'], ['polaroid', 'Polaroid']];
  function speedLabel(ms) { return Math.round(ms / 1000) + 's'; }

  function heart() {
    var s = V.show && V.show.current, on = s && s.photos[0].fav;
    var b = V.el.querySelector('[data-fav]');
    b.classList.toggle('is-on', !!on);
    b.querySelector('span').textContent = on ? 'Favourite' : 'Favourite';
  }

  App.register('photos', {
    show: function (el, opts) {
      if (!D.photos.length) {
        el.innerHTML = '<div class="photos" style="display:flex;align-items:center;justify-content:center;height:100%"><div style="text-align:center"><div class="serif" style="font-size:34px;font-style:italic;color:#8b96a5">No photos yet</div><div class="label" style="margin-top:12px;color:#8b96a5">Drop images in the bucket and they\u2019ll appear here</div></div></div>';
        return;
      }
      if (!V.el) {
        V.el = el;
        el.innerHTML = '<div class="photos">' +
          '<div class="ph-stage"></div>' +
          '<button class="ph-zone ph-zone--l" data-prev aria-label="Previous"></button>' +
          '<button class="ph-zone ph-zone--c" data-loud aria-label="Show details"></button>' +
          '<button class="ph-zone ph-zone--r" data-next aria-label="Next"></button>' +
          '<div class="ph-top"><div class="seg seg--glass">' + LAYOUTS.map(function (l) {
            return '<button data-layout="' + l[0] + '" class="' + (l[0] === V.layout ? 'is-on' : '') + '">' + l[1] + '</button>';
          }).join('') + '</div>' +
          '<div class="seg seg--glass">' + App.SLIDE_CHOICES.map(function (ms) {
            return '<button data-speed="' + ms + '" class="' + (ms === App.slideMs() ? 'is-on' : '') + '">' + speedLabel(ms) + '</button>';
          }).join('') + '</div></div>' +
          '<div class="ph-bottom">' +
          '  <button class="ph-btn" data-prev>' + App.icon('left', 30) + '</button>' +
          '  <button class="ph-btn ph-btn--fav" data-fav>' + App.icon('heart', 30) + '<span>Favourite</span></button>' +
          '  <button class="ph-btn" data-next>' + App.icon('right', 30) + '</button>' +
          '</div></div>';
        V.show = new App.Slideshow(el.querySelector('.ph-stage'), { layout: V.layout, onChange: function () { setTimeout(heart); } });
        el.addEventListener('click', function (e) {
          var t = e.target.closest('button');
          if (!t) return;
          if (t.hasAttribute('data-next')) V.show.next();
          if (t.hasAttribute('data-prev')) V.show.prev();
          if (t.hasAttribute('data-loud')) { V.loud = !V.loud; el.querySelector('.photos').classList.toggle('is-loud', V.loud); }
          if (t.dataset.layout) {
            V.layout = t.dataset.layout;
            App.$$('[data-layout]', el).forEach(function (b) { b.classList.toggle('is-on', b === t); });
            V.show.setLayout(V.layout);
          }
          if (t.dataset.speed) {
            App.setSlideMs(+t.dataset.speed);
            App.$$('[data-speed]', el).forEach(function (b) { b.classList.toggle('is-on', b === t); });
          }
          if (t.hasAttribute('data-fav')) {
            var p = V.show.current && V.show.current.photos[0];
            if (!p) return;
            p.fav = !p.fav;
            heart();
            App.toast(p.fav ? 'Added to favourites · it’ll show up more often' : 'Removed from favourites', { icon: 'heart', ms: 2500 });
          }
        });
      }
      if (opts && opts.photo) V.show.showPhoto(opts.photo);
      V.show.start();
    },
    resume: function (el, opts) {
      if (opts && opts.photo) V.show.showPhoto(opts.photo);
      V.show.start();
    },
    hide: function () { if (V.show) V.show.stop(); }
  });
})();
