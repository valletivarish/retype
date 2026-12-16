// Shared by every page: bar state, compare sliders, one-time reveals, and the text boxes on the bakery sign crops.
(() => {
  const bar = document.getElementById('bar');
  const stick = () => bar.classList.toggle('stuck', scrollY > 24);
  addEventListener('scroll', stick, { passive: true }); stick();

  document.addEventListener('input', e => { const c = e.target.closest?.('.cmp'); if (c) c.style.setProperty('--x', e.target.value + '%'); });

  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' });
    document.querySelectorAll('.head, .kinds, .shots > figure, .steps li, .cell, .usegrid li, .usecards li, .show-head, .screen, .facts li, .split, .faq, .end-cta').forEach(el => {
      if (el.getBoundingClientRect().top < innerHeight) return; // already on screen: show it, don't fade it in
      el.classList.add('rv'); el.style.setProperty('--d', [...el.parentNode.children].indexOf(el) % 4); io.observe(el);
    });
  }

  // Line boxes the reader found on the bakery sign, as % of the photo, mapped onto the zoomed crop the .shot tiles show.
  const BOX = [[59.2, 26.7, 25.2, 13], [57.4, 40.9, 27, 14.3], [56.1, 56.5, 26.9, 12.5], [59.7, 66.2, 18.1, 11.6], [56, 76.8, 24.5, 11.9]];
  document.querySelectorAll('.shot[data-boxes]').forEach(el => el.insertAdjacentHTML('beforeend', BOX.map((b, i) =>
    `<i class="${i === 1 && el.dataset.boxes === 'hit' ? 'hit' : ''}" style="left:${b[0] * 2.6 - 124.8}%;top:${b[1] * 2.326 - 82.2}%;width:${b[2] * 2.6}%;height:${b[3] * 2.326}%"></i>`).join('')));
})();
