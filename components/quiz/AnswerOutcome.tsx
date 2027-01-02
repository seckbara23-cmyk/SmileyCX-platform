/**
 * After the answers are sent, says in a sign and in words which choice was right
 * and which chosen one was wrong. The colours alone said it: nothing for a screen
 * reader, and little for someone who does not tell green from red. Same signs as
 * DragMatchQuestion.
 */
export default function AnswerOutcome({ correct, wrong }: { correct?: boolean; wrong?: boolean }) {
  if (!correct && !wrong) return null
  return (
    <span className="ml-2 font-bold">
      <span aria-hidden>{correct ? '✓' : '✗'}</span>
      <span className="sr-only">{correct ? ' Bonne réponse' : ' Votre réponse, incorrecte'}</span>
    </span>
  )
}
