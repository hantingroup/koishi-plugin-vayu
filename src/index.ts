import type { Context, h, Session, Tables } from 'koishi'
import {} from '@koishijs/plugin-help'
import { $, Schema, sleep, Time } from 'koishi'
import {} from 'koishi-plugin-jieba'
import zhCN from '../locales/zh-CN.yml'
import { mergeChunks } from './algorithm'

export const name = 'vayu'

export interface Config {
  prompt: string
  dataUrl: string
  interval: number
  maxChunks: number
  punctBias: number
}

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    prompt: Schema.string().description('答案提示词。').default('%'),
    dataUrl: Schema.string().role('link').description('题库地址。').default('https://raw.githubusercontent.com/hantingroup/data/refs/heads/main/vayu.csv'),
    interval: Schema.number().default(3 * Time.second).role('ms').description('间隔时间。'),
    maxChunks: Schema.number().default(5).description('最大分句数。'),
  }),
  Schema.object({
    punctBias: Schema.number().min(0).step(0.01).default(0.7).max(1).role('slider').description('标点偏好系数，小于1时鼓励在标点处断句，大于1时抑制。'),
  }).description('高级设置'),
])

declare module 'koishi' {
  interface Events {
    'vayu/chunk': (
      session: Session,
      vayu: Tables['vayu'],
      type: 'head' | 'body' | 'tail',
      output: h[],
      chunk: string,
    ) => void
    'vayu/answer': (session: Session, vayu: Tables['vayu'], output: h[]) => void
    'vayu/right': (session: Session, vayu: Tables['vayu'], output: h[], answer: string) => void
    'vayu/wrong': (session: Session, vayu: Tables['vayu'], output: h[], answer: string) => void
  }

  interface Tables {
    vayu: {
      id: number
      vayu: string
      source: string
      answer: string
      desc: string
    }
  }
}

export const inject = ['database', 'jieba']

const SPACE = /\s+/

export async function apply(ctx: Context, config: Config) {
  ctx.i18n.define('zh-CN', zhCN)

  ctx.model.extend('vayu', {
    id: 'unsigned',
    vayu: 'char',
    source: 'string',
    answer: 'string',
    desc: 'string',
  }, { primary: 'id' })

  const disposes = new Map<NonNullable<Session['cid']>, () => void>()

  ctx.command('vayu [id:number]')
    .option('interval', '-i <interval:number>')
    .option('answer', '-a')
    .option('bias', '-b <bias:number>', { hidden: true })
    .action(async ({ options, session }, vayuId?: number) => {
      if (!session)
        return

      const [vayu] = await ctx.database.select('vayu', vayuId ? { id: vayuId } : {})
        .orderBy($.random)
        .limit(1)
        .execute()
      if (!vayu)
        return session.text('.not-found')

      if (options?.answer) {
        const output = session.i18n('.answer', vayu)
        ctx.emit('vayu/answer', session, vayu, output)
        return output
      }

      const description = vayu.desc.trim()
      const words = description.startsWith('1.')
        ? description.split(SPACE).map(word => `${word} `)
        : ctx.jieba.cut(description)

      const chunks = mergeChunks(words, config.maxChunks, options?.bias ?? config.punctBias)
      const interval = (options?.interval || 0) * 1000 || config.interval

      if (config.prompt) {
        disposes.get(session.cid)?.()
        const dispose = ctx.channel(session.cid).on('message', async (session) => {
          let content = session.stripped.content.trim()
          if (content.startsWith(config.prompt)) {
            content = content.slice(config.prompt.length).trim()
            content && await session.execute(`vayu.answer ${vayu.id} ${content}`)
          }
        })
        disposes.set(session.cid, dispose)
      }

      let type: 'head' | 'body' | 'tail' = 'head'
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index]
        const params = Object.assign({ chunk }, vayu)
        if (index === chunks.length - 1)
          type = 'tail'
        const output = session.i18n(`.${type}`, params)
        ctx.emit('vayu/chunk', session, vayu, type, output, chunk)
        await session.send(output)
        await sleep(interval)
        type = 'body'
      }
    })
    .subcommand('.answer <id:number> <answer:string>')
    .option('continue', '-c', { value: true })
    .action(async ({ session, options }, id, answer) => {
      if (!session)
        return
      const [vayu] = await ctx.database.get('vayu', { id })
      if (!vayu)
        return session.text('.not-found')
      if (vayu.answer.split('/').includes(answer)) {
        const output = session.i18n('.right')
        ctx.emit('vayu/right', session, vayu, output, answer)
        if (options?.continue)
          session.execute('vayu')
        return output
      }
      else {
        const output = session.i18n('.wrong')
        ctx.emit('vayu/wrong', session, vayu, output, answer)
        return output
      }
    })

  const stats = await ctx.database.stats()
  if (!stats.tables.vayu?.count) {
    ctx.logger.info('downloading vayus...')
    const parser = (await import('csv-parse')).parse({ columns: true })
    const buffer: Tables['vayu'][] = []
    parser.on('readable', () => {
      let record = parser.read()
      while (record !== null) {
        buffer.push(record)
        record = parser.read()
      }
    })
    parser.write(await ctx.http.get(config.dataUrl))
    parser.end(() => {
      ctx.database.upsert('vayu', buffer)
      ctx.logger.info(`downloaded ${buffer.length} vayu records`)
    })
  }
}
