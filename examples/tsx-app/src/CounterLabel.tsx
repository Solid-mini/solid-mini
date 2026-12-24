export default function CounterLabel(props: { value: number; local: number }) {
  return <view class="readings">
    <text id="native-value" data-value={props.value}>{props.value}</text>
    <text id="native-local" data-value={props.local}>本地状态 {props.local}</text>
  </view>;
}
