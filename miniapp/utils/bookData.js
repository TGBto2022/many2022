/** 预约项目（与 H5 index.html 的 bookingFull 保持一致，含分类与体验价） */
export const BOOK_CATS = ['全部', '本草类', '器械类', '保健类', '药食同源类']

export const BOOK_ITEMS = [
  { n: '健康咨询', p: 550, cat: '保健类', img: 'img/svc-consult.png', s: ['10:00', '11:00', '14:00'] },
  { n: '三伏贴', p: 150, cat: '本草类', img: 'img/svc-patch.png', s: ['10:00', '11:00', '14:00'] },
  { n: '大付汤药', p: 140, cat: '本草类', img: 'img/decoction.png', s: ['10:00', '11:00', '14:00'] },
  { n: '耳部刮痧', p: 200, cat: '保健类', img: 'img/svc-guasha.png', s: ['10:00', '10:20', '14:40'] },
  { n: '线上研合单次课', p: 388, was: 588, cat: '保健类', img: 'img/course.png', s: ['10:00', '11:00', '14:00'] },
  { n: '火灸卡单次服务费', p: 600, cat: '器械类', img: 'img/fire.png', s: ['10:00', '10:30', '14:30'] },
  { n: '体态调整', p: 1980, cat: '保健类', img: 'img/svc-tuina.png', s: ['10:00', '11:00', '14:00'] },
  { n: '艾灸卡单次服务费', p: 400, cat: '器械类', img: 'img/moxa.png', s: ['10:00', '11:00', '14:00'] },
  { n: '贴耳穴', p: 150, cat: '本草类', img: 'img/svc-patch.png', s: ['10:00', '11:00', '14:00'] },
  { n: '小付汤药', p: 100, cat: '本草类', img: 'img/decoction.png', s: ['10:00', '11:00', '14:00'] },
  { n: '传统针灸', p: 400, cat: '器械类', img: 'img/svc-needle.png', s: ['10:00', '11:00', '14:00'] },
  { n: '非会员半月药茶', p: 300, cat: '药食同源类', img: 'img/svc-tea.png', s: ['10:00', '11:00', '14:00'] },
  { n: '蝉拔', p: 400, cat: '器械类', img: 'img/svc-cup.png', s: ['10:00', '11:00', '14:00'] },
  { n: '火灸', p: 600, cat: '器械类', img: 'img/fire.png', s: ['10:00', '11:00', '14:00'] },
  { n: '代煎服务费/付', p: 10, cat: '本草类', img: 'img/decoction.png', s: ['10:00', '11:00', '14:00'] },
  { n: '单次诊费', p: 150, cat: '保健类', img: 'img/svc-consult.png', s: ['10:00', '11:00', '14:00'] },
  { n: '会员半月药茶', p: 280, cat: '药食同源类', img: 'img/svc-tea.png', s: ['10:00', '11:00', '14:00'] },
  { n: '疗愈房间费（私拍不发）', p: 300, was: 999, cat: '保健类', img: 'img/svc-room.png', s: ['10:00', '11:00', '14:00'] },
  { n: '单次理疗服务', p: 400, was: 400, cat: '保健类', img: 'img/svc-tuina.png', s: ['10:00', '14:00'], range: true },
  { n: '正骨', p: 600, was: 1000, cat: '保健类', img: 'img/svc-tuina.png', s: ['10:00', '14:00'], range: true },
  { n: '徒手驻颜', p: 300, was: 500, cat: '保健类', img: 'img/svc-tuina.png', s: ['10:00', '14:00'], range: true },
  { n: '单次艾灸', p: 300, was: 400, cat: '器械类', img: 'img/moxa.png', s: ['10:00', '11:00', '21:00'] },
  { n: '单次罐疗', p: 300, was: 400, cat: '器械类', img: 'img/svc-cup.png', s: ['10:00', '10:30', '21:30'] }
]

/** 周三只排这两项（与 H5 一致） */
export const WEDNESDAY_ITEMS = ['单次艾灸', '单次罐疗']

/** 生成未来 7 天日期条 */
export function next7Days() {
  const out = []
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const now = new Date()
  for (let i = 0; i < 7; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    out.push({
      date: d.getFullYear() + '-' + mm + '-' + dd,
      label: mm + '.' + dd,
      week: week[d.getDay()],
      weekday: d.getDay()
    })
  }
  return out
}
