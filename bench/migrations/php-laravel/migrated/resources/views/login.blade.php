@extends('layout')
@section('title', 'Entrar')
@section('description', 'Acceso del personal')
@section('canonical', '/entrar')
@section('content')
<h1>Entrar</h1>
@if ($error)
<p class="error">{{ $error }}</p>
@endif
<form method="post" action="/entrar">
@csrf
<label>Usuario <input name="username" value="{{ $username }}"></label>
<label>Contraseña <input type="password" name="password"></label>
<button>Entrar</button>
</form>
@endsection
